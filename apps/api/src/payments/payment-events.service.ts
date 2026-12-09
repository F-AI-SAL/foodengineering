import { Inject, Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma } from "@prisma/client";
import { ClaimedJob, JobQueueService, JobRegistry } from "../jobs";
import { OutboxService } from "../outbox";
import { OrdersService } from "../orders/orders.service";
import { PrismaService } from "../prisma/prisma.service";
import { chargeKey, paymentStatusAfterRefund, refundKey } from "./ledger";
import { raiseIssue } from "./payment-issues";
import { NormalizedEvent, PaymentProvider } from "./payment-provider";
import { PAYMENT_PROVIDER } from "./payments.tokens";

export const PROCESS_EVENT_JOB = "payments.process_event";
const TX = { maxWait: 10_000, timeout: 20_000 };

interface Applied {
  note?: string;
  confirmOrderId?: string;
}

/**
 * Webhook inbox + state machine. A verified event is stored once (unique provider + event id) and processed by a job,
 * so the HTTP handler answers fast and a crash or a provider retry can never apply an event twice.
 */
@Injectable()
export class PaymentEventsService implements OnModuleInit {
  private readonly logger = new Logger(PaymentEventsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: JobQueueService,
    private readonly registry: JobRegistry,
    private readonly outbox: OutboxService,
    private readonly orders: OrdersService,
    private readonly config: ConfigService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider | null
  ) {}

  onModuleInit() {
    this.registry.register(PROCESS_EVENT_JOB, (job) => this.processJob(job));
  }

  /** Verifies the signature over the raw bytes, then stores and queues the event. Throws InvalidWebhookError if forged. */
  async ingestWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>) {
    if (!this.provider) {
      throw new Error("no payment provider configured");
    }
    return this.ingest(this.provider.name, this.provider.verifyWebhook(rawBody, headers));
  }

  async ingest(provider: string, event: NormalizedEvent, opts: { processNow?: boolean } = {}): Promise<{ duplicate: boolean; id?: bigint }> {
    const ignored = event.type === "ignored";
    const id = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: bigint }[]>`
        INSERT INTO "PaymentEvent" ("provider", "eventId", "type", "providerRef", "payload", "processedAt")
        VALUES (${provider}, ${event.id}, ${event.type}, ${event.paymentRef ?? null}, ${JSON.stringify(event)}::jsonb, ${ignored ? new Date() : null})
        ON CONFLICT ("provider", "eventId") DO NOTHING
        RETURNING "id"`;
      if (!rows.length) return undefined;
      if (!ignored) {
        await this.queue.enqueue(tx, {
          type: PROCESS_EVENT_JOB,
          payload: { inboxId: String(rows[0].id) },
          dedupeKey: `payment-event:${provider}:${event.id}`,
          maxAttempts: 10
        });
      }
      return rows[0].id;
    });
    if (id === undefined) return { duplicate: true };
    if (opts.processNow && !ignored) await this.process(id);
    return { duplicate: false, id };
  }

  private async processJob(job: ClaimedJob) {
    try {
      await this.process(BigInt(String(job.payload.inboxId)));
    } catch (error) {
      if (job.attempts >= job.maxAttempts) {
        await raiseIssue(this.prisma, {
          kind: "orphan_event",
          providerRef: `event-${job.payload.inboxId}`,
          detail: `payment event ${job.payload.inboxId} could not be applied after ${job.attempts} attempts: ${(error as Error).message}`
        });
      }
      throw error;
    }
  }

  /** Applies one stored event exactly once. Safe to call repeatedly and concurrently. */
  async process(inboxId: bigint): Promise<"applied" | "skipped"> {
    const applied = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.paymentEvent.updateMany({ where: { id: inboxId, processedAt: null }, data: { processedAt: new Date() } });
      if (claim.count !== 1) return null; // someone else has it, or it was already applied
      const row = await tx.paymentEvent.findUniqueOrThrow({ where: { id: inboxId } });
      const result = await this.apply(tx, row.provider, row.payload as unknown as NormalizedEvent);
      if (result.note) {
        await tx.paymentEvent.update({ where: { id: inboxId }, data: { error: result.note.slice(0, 500) } });
      }
      return result;
    }, TX);
    if (!applied) return "skipped";
    if (applied.confirmOrderId && (this.config.get<string>("PAYMENTS_AUTO_CONFIRM") ?? process.env.PAYMENTS_AUTO_CONFIRM) === "on") {
      await this.orders
        .updateStatus(applied.confirmOrderId, { status: "confirmed", reason: "payment_received" } as never, { type: "system" })
        .catch((e) => this.logger.warn(`payments.auto_confirm_failed order=${applied.confirmOrderId}: ${(e as Error).message}`));
    }
    return "applied";
  }

  private async apply(tx: Prisma.TransactionClient, provider: string, event: NormalizedEvent): Promise<Applied> {
    switch (event.type) {
      case "payment.succeeded":
        return this.paymentSucceeded(tx, provider, event);
      case "payment.failed":
      case "payment.canceled": {
        const payment = await this.findPayment(tx, provider, event.paymentRef);
        const status = event.type === "payment.failed" ? "failed" : "canceled";
        await tx.payment.updateMany({ where: { id: payment.id, status: { in: ["created", "requires_action"] } }, data: { status } });
        return {};
      }
      case "refund.succeeded": {
        const refund = await this.findRefund(tx, event);
        await this.refundSucceeded(tx, refund.id);
        return {};
      }
      case "refund.failed": {
        const refund = await this.findRefund(tx, event);
        await this.refundFailed(tx, refund.id);
        return {};
      }
      default:
        return {};
    }
  }

  private async findPayment(tx: Prisma.TransactionClient, provider: string, ref?: string) {
    if (!ref) throw new Error("event has no payment reference");
    const payment = await tx.payment.findUnique({ where: { provider_providerRef: { provider, providerRef: ref } } });
    // Throwing rolls back and retries with backoff; the issue is raised only if every retry fails.
    if (!payment) throw new Error(`unknown payment reference ${ref}`);
    return payment;
  }

  private async findRefund(tx: Prisma.TransactionClient, event: NormalizedEvent) {
    const refund = event.refundId
      ? await tx.refund.findUnique({ where: { id: event.refundId } })
      : event.refundRef
        ? await tx.refund.findFirst({ where: { providerRef: event.refundRef } })
        : null;
    if (!refund) throw new Error(`unknown refund ${event.refundId ?? event.refundRef}`);
    return refund;
  }

  private async paymentSucceeded(tx: Prisma.TransactionClient, provider: string, event: NormalizedEvent): Promise<Applied> {
    const payment = await this.findPayment(tx, provider, event.paymentRef);
    if (
      (event.amountMinor !== undefined && event.amountMinor !== payment.amountMinor) ||
      (event.currency !== undefined && event.currency.toUpperCase() !== payment.currency.toUpperCase())
    ) {
      // Never mark an order paid for an amount we did not ask for. A person decides.
      await raiseIssue(tx, {
        kind: "amount_mismatch",
        paymentId: payment.id,
        providerRef: event.paymentRef,
        expectedMinor: payment.amountMinor,
        actualMinor: event.amountMinor,
        detail: `webhook reported ${event.amountMinor} ${event.currency}, we asked for ${payment.amountMinor} ${payment.currency}`
      });
      return { note: "amount mismatch: payment left unchanged, issue opened" };
    }

    const moved = await tx.payment.updateMany({
      where: { id: payment.id, status: { not: "succeeded" } },
      data: { status: "succeeded", paidAt: event.occurredAt ? new Date(event.occurredAt) : new Date(), failureCode: null }
    });
    if (moved.count !== 1) return { note: "already succeeded" };

    await tx.ledgerEntry.createMany({
      data: [{ entryKey: chargeKey(payment.id), paymentId: payment.id, orderId: payment.orderId, kind: "charge", amountMinor: payment.amountMinor, currency: payment.currency, providerRef: payment.providerRef }],
      skipDuplicates: true
    });

    const order = await tx.order.updateMany({ where: { id: payment.orderId, paymentStatus: "unpaid" }, data: { paymentStatus: "paid" } });
    if (order.count !== 1) {
      // Money was collected twice for one order (e.g. the customer paid an older checkout page). Keep the ledger true, flag it.
      await raiseIssue(tx, {
        kind: "duplicate_charge",
        paymentId: payment.id,
        providerRef: payment.providerRef ?? undefined,
        actualMinor: payment.amountMinor,
        detail: `order ${payment.orderId} was already paid when payment ${payment.id} succeeded: refund one of them`
      });
      return { note: "order already paid: duplicate charge flagged" };
    }
    await this.outbox.emit(tx, {
      type: "payment.succeeded",
      aggregateType: "order",
      aggregateId: payment.orderId,
      payload: { orderId: payment.orderId, paymentId: payment.id, amountMinor: payment.amountMinor, currency: payment.currency }
    });
    return { confirmOrderId: payment.orderId };
  }

  /** Idempotent: the conditional status change decides who applies it. */
  async refundSucceeded(tx: Prisma.TransactionClient, refundId: string): Promise<void> {
    const moved = await tx.refund.updateMany({ where: { id: refundId, status: { not: "succeeded" } }, data: { status: "succeeded" } });
    if (moved.count !== 1) return;
    const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId } });
    // A refund that was marked failed earlier and succeeded later never held a reservation: release at most what is held.
    const payment = await tx.payment.update({
      where: { id: refund.paymentId },
      data: { refundedMinor: { increment: refund.amountMinor } }
    });
    await tx.$executeRaw`UPDATE "Payment" SET "refundReservedMinor" = GREATEST("refundReservedMinor" - ${refund.amountMinor}, 0) WHERE "id" = ${payment.id}`;
    await tx.ledgerEntry.createMany({
      data: [{ entryKey: refundKey(refund.id), paymentId: payment.id, orderId: payment.orderId, kind: "refund", amountMinor: -refund.amountMinor, currency: payment.currency, providerRef: refund.providerRef }],
      skipDuplicates: true
    });
    await tx.order.updateMany({
      where: { id: payment.orderId, paymentStatus: { not: "unpaid" } },
      data: { paymentStatus: paymentStatusAfterRefund(payment.amountMinor, payment.refundedMinor) }
    });
    await this.outbox.emit(tx, {
      type: "payment.refunded",
      aggregateType: "order",
      aggregateId: payment.orderId,
      payload: { orderId: payment.orderId, paymentId: payment.id, refundId: refund.id, amountMinor: refund.amountMinor, currency: payment.currency }
    });
  }

  async refundFailed(tx: Prisma.TransactionClient, refundId: string): Promise<void> {
    const moved = await tx.refund.updateMany({ where: { id: refundId, status: "pending" }, data: { status: "failed" } });
    if (moved.count !== 1) return;
    const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId } });
    await tx.$executeRaw`UPDATE "Payment" SET "refundReservedMinor" = GREATEST("refundReservedMinor" - ${refund.amountMinor}, 0) WHERE "id" = ${refund.paymentId}`;
  }
}
