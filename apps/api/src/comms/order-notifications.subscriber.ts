import { Injectable, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { DispatchedEvent, OutboxSubscribers, outboxDedupeKey } from "../outbox";
import { Prisma } from "@prisma/client";
import { JobQueueService } from "../jobs";
import { COMMS_JOB_TYPE, CommsPayload } from "./comms.service";
import { renderOrderMessage } from "./templates";

export const ORDER_NOTIFICATIONS_SUBSCRIBER = "order-notifications";

/**
 * Customer notifications for order events. Off by default (COMMS_ORDER_NOTIFICATIONS=on to enable) because this is new
 * customer-facing behaviour; the events themselves are always recorded.
 */
@Injectable()
export class OrderNotifications implements OnModuleInit {
  constructor(
    private readonly subscribers: OutboxSubscribers,
    private readonly queue: JobQueueService,
    private readonly config: ConfigService
  ) {}

  onModuleInit() {
    for (const type of ["order.created", "order.status_changed"]) {
      this.subscribers.subscribe(type, ORDER_NOTIFICATIONS_SUBSCRIBER, (event, tx) => this.handle(event, tx));
    }
  }

  private enabled(): boolean {
    return (this.config.get<string>("COMMS_ORDER_NOTIFICATIONS") ?? process.env.COMMS_ORDER_NOTIFICATIONS ?? "off").toLowerCase() === "on";
  }

  async handle(event: DispatchedEvent, tx: Prisma.TransactionClient): Promise<void> {
    if (!this.enabled() || (this.config.get<string>("COMMS_MODE") ?? process.env.COMMS_MODE) !== "inprocess") {
      return;
    }
    const p = event.payload;
    const user = p.customerId ? await tx.user.findUnique({ where: { id: String(p.customerId) }, select: { name: true, email: true, phone: true } }) : null;
    if (!user) {
      return;
    }
    const message = renderOrderMessage({
      event: event.type as "order.created" | "order.status_changed",
      status: String(p.toStatus),
      orderId: String(event.aggregateId),
      customerName: user.name,
      totalMinor: typeof p.totalMinor === "number" ? p.totalMinor : undefined,
      currency: typeof p.currency === "string" ? p.currency : undefined
    });
    if (!message) {
      return;
    }
    const jobs: { payload: CommsPayload; key: string }[] = [];
    if (user.email) {
      jobs.push({ key: "email", payload: { channel: "email", to: user.email, subject: message.subject, html: message.html, text: message.text } });
    }
    if (user.phone) {
      jobs.push({ key: "whatsapp", payload: { channel: "whatsapp", to: user.phone, body: message.text } });
    }
    for (const job of jobs) {
      await this.queue.enqueue(tx, {
        type: COMMS_JOB_TYPE,
        payload: job.payload,
        dedupeKey: outboxDedupeKey(event, ORDER_NOTIFICATIONS_SUBSCRIBER, job.key),
        maxAttempts: 8
      });
    }
  }
}
