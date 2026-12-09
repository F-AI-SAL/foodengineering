import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma } from "@prisma/client";
import { FeatureFlagsService } from "../feature-flags";
import { ClaimedJob, DeferJob, JobQueueService, JobRegistry, PermanentJobError } from "../jobs";
import { PrismaService } from "../prisma/prisma.service";
import { EmailMessage, Transport, WhatsappMessage, buildEmailTransport, buildWhatsappTransport } from "./providers";

export const COMMS_JOB_TYPE = "comms.send";

export type CommsPayload =
  | { channel: "email"; to: string; subject: string; html?: string; text?: string }
  | { channel: "whatsapp"; to: string; body: string };

export type CommsMode = "remote" | "inprocess";

/** COMMS_MODE=remote (default) keeps the legacy HTTP hand-off to apps/notifications; inprocess uses outbox + jobs. */
export function parseCommsMode(value: string | undefined): CommsMode {
  return (value ?? "remote").trim().toLowerCase() === "inprocess" ? "inprocess" : "remote";
}

@Injectable()
export class CommsService implements OnModuleInit {
  private readonly logger = new Logger(CommsService.name);
  readonly mode: CommsMode;
  private readonly email: Transport<EmailMessage>;
  private readonly whatsapp: Transport<WhatsappMessage>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: JobQueueService,
    private readonly registry: JobRegistry,
    private readonly flags: FeatureFlagsService,
    config: ConfigService
  ) {
    this.mode = parseCommsMode(config.get<string>("COMMS_MODE") ?? process.env.COMMS_MODE);
    this.email = buildEmailTransport(config, this.logger);
    this.whatsapp = buildWhatsappTransport(config, this.logger);
  }

  onModuleInit() {
    // Scrub the stored payload once sent: bodies can contain one-time links.
    this.registry.register(COMMS_JOB_TYPE, (job) => this.deliver(job), { scrubOnSuccess: true });
  }

  /** Enqueue a message. Pass the caller's transaction client so the message exists only if the change committed. */
  enqueue(db: PrismaService | Prisma.TransactionClient, payload: CommsPayload, dedupeKey?: string) {
    return this.queue.enqueue(db, { type: COMMS_JOB_TYPE, payload, dedupeKey, maxAttempts: 8 });
  }

  /** Job handler. At-least-once: see docs/runbooks/outbox-jobs-comms.md for the one residual duplicate window. */
  async deliver(job: ClaimedJob): Promise<void> {
    const payload = job.payload as Partial<CommsPayload> & Record<string, unknown>;
    this.assertValid(payload);

    if (!(await this.flags.isEnabled("comms.sending_enabled"))) {
      throw new DeferJob(60_000, "comms.sending_enabled is off");
    }

    const existing = await this.prisma.messageLog.findUnique({ where: { jobId: job.id } });
    if (existing && (existing.status === "sent" || existing.status === "skipped")) {
      return; // delivered by an earlier run whose completion was lost: do not send again
    }

    const transport: Transport<any> = payload.channel === "email" ? this.email : this.whatsapp;
    const recipient = String(payload.to);
    const subject = payload.channel === "email" ? String(payload.subject) : null;
    await this.prisma.messageLog.upsert({
      where: { jobId: job.id },
      create: { jobId: job.id, channel: payload.channel!, recipient, subject, provider: transport.name, status: "sending", attempts: job.attempts },
      update: { status: "sending", attempts: job.attempts, provider: transport.name, error: null }
    });

    if (transport.name === "none") {
      this.logger.warn(`comms.skipped channel=${payload.channel}: no provider configured`);
      await this.prisma.messageLog.update({ where: { jobId: job.id }, data: { status: "skipped" } });
      return;
    }

    try {
      const result = await transport.send(payload.channel === "email" ? pickEmail(payload) : { to: recipient, body: String(payload.body) });
      await this.prisma.messageLog.update({
        where: { jobId: job.id },
        data: { status: "sent", sentAt: new Date(), providerMessageId: result.providerMessageId ?? null, error: null }
      });
    } catch (error) {
      await this.prisma.messageLog.update({ where: { jobId: job.id }, data: { status: "failed", error: (error as Error).message.slice(0, 500) } });
      throw error;
    }
  }

  private assertValid(p: Record<string, unknown>) {
    if (p.channel !== "email" && p.channel !== "whatsapp") {
      throw new PermanentJobError(`unknown channel "${String(p.channel)}"`);
    }
    if (typeof p.to !== "string" || !p.to.trim()) {
      throw new PermanentJobError("missing recipient");
    }
    if (p.channel === "email" && typeof p.subject !== "string") {
      throw new PermanentJobError("missing subject");
    }
    if (p.channel === "email" && typeof p.html !== "string" && typeof p.text !== "string") {
      throw new PermanentJobError("missing body");
    }
    if (p.channel === "whatsapp" && typeof p.body !== "string") {
      throw new PermanentJobError("missing body");
    }
  }
}

function pickEmail(p: Record<string, unknown>): EmailMessage {
  return { to: String(p.to), subject: String(p.subject), html: typeof p.html === "string" ? p.html : undefined, text: typeof p.text === "string" ? p.text : undefined };
}
