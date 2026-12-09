import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Prisma } from "@prisma/client";
import { CommsService, parseCommsMode } from "../comms";
import { PrismaService } from "../prisma/prisma.service";

type QueuePayload = {
  channel: "email" | "whatsapp";
  payload: Record<string, unknown>;
};

@Injectable()
export class NotificationsClient {
  private readonly logger = new Logger(NotificationsClient.name);
  private readonly baseUrl?: string;
  private readonly serviceKey?: string;

  constructor(
    private readonly config: ConfigService,
    private readonly comms: CommsService,
    private readonly prisma: PrismaService
  ) {
    this.baseUrl = this.config.get<string>("NOTIFICATIONS_URL");
    this.serviceKey = this.config.get<string>("NOTIFICATIONS_SHARED_SECRET");
  }

  /** `inprocess`: messages are jobs in this database (send them inside the caller's transaction). `remote`: legacy HTTP hand-off. */
  get inProcess(): boolean {
    return parseCommsMode(this.config.get<string>("COMMS_MODE") ?? process.env.COMMS_MODE) === "inprocess";
  }

  async enqueue(
    channel: "email" | "whatsapp",
    payload: Record<string, unknown>,
    opts: { tx?: Prisma.TransactionClient; dedupeKey?: string } = {}
  ) {
    if (this.inProcess) {
      await this.comms.enqueue(opts.tx ?? this.prisma, { channel, ...payload } as any, opts.dedupeKey);
      return;
    }
    if (!this.baseUrl) {
      this.logger.warn("NOTIFICATIONS_URL not set. Skipping notification enqueue.");
      return;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);

    try {
      await fetch(`${this.baseUrl}/notifications/queue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(this.serviceKey ? { "x-service-key": this.serviceKey } : {})
        },
        body: JSON.stringify({ channel, payload } satisfies QueuePayload),
        signal: controller.signal
      });
    } catch (error) {
      this.logger.warn("Notification enqueue failed.", error as Error);
    } finally {
      clearTimeout(timeout);
    }
  }
}
