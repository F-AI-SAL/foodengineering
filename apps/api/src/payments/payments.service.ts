import {
  BadGatewayException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { FeatureFlagsService } from "../feature-flags";
import { PrismaService } from "../prisma/prisma.service";
import { refundableMinor } from "./ledger";
import { PaymentEventsService } from "./payment-events.service";
import { PaymentProvider } from "./payment-provider";
import { PAYMENT_PROVIDER } from "./payments.tokens";

export type PaymentsMode = "off" | "optional" | "required";

/** PAYMENTS_MODE: off (default) = no online payments; optional = available; required = an order cannot be confirmed until paid. */
export function parsePaymentsMode(value: string | undefined): PaymentsMode {
  const v = (value ?? "off").trim().toLowerCase();
  return v === "optional" || v === "required" ? v : "off";
}

export interface Actor {
  sub: string;
  role: string;
}

const STAFF = new Set(["owner", "admin", "manager", "support"]);
/** A payment still without a provider reference after this long is treated as abandoned (and reported by reconciliation). */
const CREATING_GRACE_MS = 30_000;
const CLOSED_ORDER_STATUSES = new Set(["cancelled", "delivered"]);

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);
  private readonly mode: PaymentsMode;

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: PaymentEventsService,
    private readonly flags: FeatureFlagsService,
    private readonly config: ConfigService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider | null
  ) {
    this.mode = parsePaymentsMode(config.get<string>("PAYMENTS_MODE") ?? process.env.PAYMENTS_MODE);
  }

  private requireProvider(): PaymentProvider {
    if (this.mode === "off" || !this.provider) {
      throw new ServiceUnavailableException({ statusCode: 503, error: "Service Unavailable", message: "Online payments are not enabled.", code: "payments_disabled" });
    }
    return this.provider;
  }

  private async loadOrderFor(orderId: string, actor: Actor) {
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    // Customers get 404 for other people's orders so ids cannot be probed.
    if (!order || (!STAFF.has(actor.role) && order.customerId !== actor.sub)) {
      throw new NotFoundException("Order not found");
    }
    return order;
  }

  /**
   * Starts (or resumes) a hosted checkout for an order. The amount and currency come from the order row, never from the
   * request. A per-order advisory lock makes concurrent calls share one payment instead of opening two checkout pages.
   */
  async createForOrder(orderId: string, actor: Actor, attempt = 0): Promise<ReturnType<PaymentsService["view"]>> {
    const provider = this.requireProvider();
    if (!(await this.flags.isEnabled("payments.checkout_enabled"))) {
      throw new ServiceUnavailableException({ statusCode: 503, error: "Service Unavailable", message: "Payments are temporarily switched off.", code: "FEATURE_DISABLED" });
    }
    const order = await this.loadOrderFor(orderId, actor);
    if (CLOSED_ORDER_STATUSES.has(order.status)) {
      throw new ConflictException({ statusCode: 409, error: "Conflict", message: `The order is ${order.status}.`, code: "order_closed" });
    }
    if (order.paymentStatus !== "unpaid") {
      throw new ConflictException({ statusCode: 409, error: "Conflict", message: "The order is already paid.", code: "already_paid" });
    }
    if (order.totalMinor === null || order.totalMinor === undefined) {
      throw new UnprocessableEntityException({ statusCode: 422, error: "Unprocessable Entity", message: "The order has no priced total.", code: "order_not_priced" });
    }
    if (order.totalMinor <= 0) {
      throw new UnprocessableEntityException({ statusCode: 422, error: "Unprocessable Entity", message: "There is nothing to pay.", code: "nothing_to_pay" });
    }

    const amountMinor = order.totalMinor;
    const { payment, state } = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"payment:" + orderId}))`;
      const freshAfter = new Date(Date.now() - CREATING_GRACE_MS);
      const open = await tx.payment.findFirst({
        where: {
          orderId,
          provider: provider.name,
          amountMinor,
          currency: order.currency,
          OR: [
            { status: "requires_action", AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }] },
            // Another request is talking to the provider right now: share its result instead of opening a second checkout.
            { status: "created", createdAt: { gt: freshAfter } }
          ]
        },
        orderBy: { createdAt: "desc" }
      });
      if (open) return { payment: open, state: open.status === "created" ? ("pending" as const) : ("reused" as const) };
      const created = await tx.payment.create({ data: { orderId, provider: provider.name, amountMinor, currency: order.currency } });
      return { payment: created, state: "new" as const };
    });
    if (state === "reused") return this.view(payment);
    if (state === "pending") {
      const settled = await this.waitUntilSettled(payment.id);
      if (settled?.status === "requires_action") return this.view(settled);
      if (attempt === 0 && settled?.status === "failed") return this.createForOrder(orderId, actor, 1);
      throw new ConflictException({ statusCode: 409, error: "Conflict", message: "A payment for this order is already being started. Try again in a moment.", code: "payment_in_progress" });
    }

    const appUrl = (this.config.get<string>("APP_URL") ?? "").replace(/\/$/, "");
    try {
      const checkout = await provider.createCheckout({
        paymentId: payment.id,
        orderId,
        amountMinor,
        currency: order.currency,
        description: `Order #${orderId.slice(0, 8)}`,
        successUrl: this.config.get<string>("PAYMENTS_SUCCESS_URL") ?? `${appUrl}/account?paid=${orderId}`,
        cancelUrl: this.config.get<string>("PAYMENTS_CANCEL_URL") ?? `${appUrl}/account?payment_cancelled=${orderId}`
      });
      const updated = await this.prisma.payment.update({
        where: { id: payment.id },
        data: { providerRef: checkout.providerRef, checkoutUrl: checkout.checkoutUrl, expiresAt: checkout.expiresAt ?? null, status: "requires_action" }
      });
      return this.view(updated);
    } catch (error) {
      this.logger.error(`payments.checkout_failed payment=${payment.id}: ${(error as Error).message}`);
      await this.prisma.payment.update({ where: { id: payment.id }, data: { status: "failed", failureCode: "provider_error" } });
      throw new BadGatewayException("The payment provider could not start the checkout. Please try again.");
    }
  }

  private async waitUntilSettled(paymentId: string, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const p = await this.prisma.payment.findUnique({ where: { id: paymentId } });
      if (!p || p.status !== "created" || Date.now() > deadline) return p;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async listForOrder(orderId: string, actor: Actor) {
    await this.loadOrderFor(orderId, actor);
    const rows = await this.prisma.payment.findMany({ where: { orderId }, orderBy: { createdAt: "desc" }, include: { refunds: { orderBy: { createdAt: "asc" } } } });
    return rows.map((p) => ({ ...this.view(p), refunds: p.refunds }));
  }

  /**
   * Refund (full by default). The amount is reserved with a conditional UPDATE before the provider is called, so two
   * concurrent requests can never refund more than was collected. The final state arrives by webhook.
   */
  async refund(paymentId: string, input: { amountMinor?: number; reason?: string }, actor: Actor) {
    const provider = this.requireProvider();
    const payment = await this.prisma.payment.findUnique({ where: { id: paymentId } });
    if (!payment) throw new NotFoundException("Payment not found");
    if (payment.status !== "succeeded" || !payment.providerRef) {
      throw new ConflictException({ statusCode: 409, error: "Conflict", message: "Only a successful payment can be refunded.", code: "not_refundable" });
    }
    const amount = input.amountMinor ?? refundableMinor(payment);
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new UnprocessableEntityException({ statusCode: 422, error: "Unprocessable Entity", message: "Nothing left to refund.", code: "nothing_to_refund" });
    }

    const refund = await this.prisma.$transaction(async (tx) => {
      const reserved = await tx.$executeRaw`
        UPDATE "Payment" SET "refundReservedMinor" = "refundReservedMinor" + ${amount}
        WHERE "id" = ${payment.id} AND "status" = 'succeeded'
          AND "refundedMinor" + "refundReservedMinor" + ${amount} <= "amountMinor"`;
      if (reserved !== 1) {
        throw new ConflictException({ statusCode: 409, error: "Conflict", message: "The amount exceeds what can still be refunded.", code: "refund_exceeds_payment" });
      }
      return tx.refund.create({ data: { paymentId: payment.id, amountMinor: amount, reason: input.reason ?? null, createdBy: actor.sub } });
    });

    try {
      const out = await provider.refund({ refundId: refund.id, paymentRef: payment.providerRef, amountMinor: amount, reason: input.reason });
      await this.prisma.refund.update({ where: { id: refund.id }, data: { providerRef: out.providerRef } });
      if (out.status === "succeeded") {
        await this.prisma.$transaction((tx) => this.events.refundSucceeded(tx, refund.id));
      } else if (out.status === "failed") {
        await this.prisma.$transaction((tx) => this.events.refundFailed(tx, refund.id));
        throw new BadGatewayException("The provider declined the refund.");
      }
    } catch (error) {
      if (error instanceof BadGatewayException) throw error;
      this.logger.error(`payments.refund_failed refund=${refund.id}: ${(error as Error).message}`);
      await this.prisma.$transaction((tx) => this.events.refundFailed(tx, refund.id));
      throw new BadGatewayException("The payment provider could not process the refund. Nothing was refunded.");
    }
    return this.prisma.refund.findUniqueOrThrow({ where: { id: refund.id } });
  }

  private view(p: { id: string; orderId: string; provider: string; status: string; amountMinor: number; currency: string; refundedMinor: number; checkoutUrl: string | null; expiresAt: Date | null; paidAt: Date | null }) {
    return {
      id: p.id,
      orderId: p.orderId,
      provider: p.provider,
      status: p.status,
      amountMinor: p.amountMinor,
      currency: p.currency,
      refundedMinor: p.refundedMinor,
      checkoutUrl: p.status === "requires_action" ? p.checkoutUrl : null,
      expiresAt: p.expiresAt,
      paidAt: p.paidAt
    };
  }
}
