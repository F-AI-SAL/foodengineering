import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Cron } from "@nestjs/schedule";
import { retryDelayMs } from "../jobs/backoff";
import { backgroundEnabled } from "../jobs/process-role";
import { PrismaService } from "../prisma/prisma.service";
import { OutboxSubscribers } from "./outbox-subscribers";

export const OUTBOX_MAX_ATTEMPTS = 10;

/**
 * Moves committed outbox events to their subscribers. Each event is handled in its own transaction:
 * claim (FOR UPDATE SKIP LOCKED) -> run subscribers -> mark dispatched. A crash rolls the whole thing back, so the
 * event is simply handled again; subscribers must therefore be idempotent (enqueue with a dedupe key).
 */
@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(OutboxRelay.name);
  private stopping = false;
  private loop?: Promise<void>;
  private wake?: () => void;

  constructor(
    private readonly prisma: PrismaService,
    private readonly subscribers: OutboxSubscribers,
    private readonly config: ConfigService
  ) {}

  onApplicationBootstrap() {
    if (backgroundEnabled()) {
      this.loop = this.run();
    }
  }

  async onModuleDestroy() {
    this.stopping = true;
    this.wake?.();
    await this.loop;
  }

  /** Processes up to `batch` events. Returns how many were dispatched and how many failed. */
  async runOnce(batch = 50, now = new Date()): Promise<{ dispatched: number; failed: number }> {
    let dispatched = 0;
    let failed = 0;
    for (let i = 0; i < batch; i++) {
      const outcome = await this.processOne(now);
      if (outcome === "empty") break;
      if (outcome === "dispatched") dispatched++;
      else failed++;
    }
    return { dispatched, failed };
  }

  private async processOne(now: Date): Promise<"empty" | "dispatched" | "failed"> {
    let claimedId: bigint | undefined;
    let attemptsBefore = 0;
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          const rows = await tx.$queryRaw<{ id: bigint; type: string; aggregateType: string; aggregateId: string; payload: Record<string, any>; attempts: number }[]>`
            SELECT "id", "type", "aggregateType", "aggregateId", "payload", "attempts" FROM "OutboxEvent"
            WHERE "dispatchedAt" IS NULL AND "nextAttemptAt" <= ${now} AND "attempts" < ${OUTBOX_MAX_ATTEMPTS}
            ORDER BY "id" LIMIT 1 FOR UPDATE SKIP LOCKED`;
          const event = rows[0];
          if (!event) {
            return "empty" as const;
          }
          claimedId = event.id;
          attemptsBefore = event.attempts;
          for (const sub of this.subscribers.for(event.type)) {
            await sub.fn(event, tx);
          }
          await tx.outboxEvent.update({ where: { id: event.id }, data: { dispatchedAt: new Date(), lastError: null } });
          return "dispatched" as const;
        },
        { maxWait: 10_000, timeout: 20_000 }
      );
    } catch (error) {
      if (claimedId === undefined) {
        throw error;
      }
      const attempts = attemptsBefore + 1;
      const message = (error as Error).message?.slice(0, 1000) ?? "unknown";
      await this.prisma.outboxEvent.update({
        where: { id: claimedId },
        data: { attempts, lastError: message, nextAttemptAt: new Date(now.getTime() + retryDelayMs(attempts)) }
      });
      this.logger.error(`outbox.failed id=${claimedId} attempt=${attempts}/${OUTBOX_MAX_ATTEMPTS}: ${message}`);
      return "failed";
    }
  }

  private async run() {
    const pollMs = Number(this.config.get<string>("OUTBOX_POLL_MS") ?? 1000) || 1000;
    while (!this.stopping) {
      let busy = false;
      try {
        busy = (await this.runOnce()).dispatched > 0;
      } catch (error) {
        this.logger.error(`outbox relay iteration failed: ${(error as Error).message}`);
      }
      if (!busy && !this.stopping) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, pollMs);
          timer.unref?.();
          this.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
    }
  }

  /** Housekeeping: delete events dispatched more than OUTBOX_RETENTION_DAYS ago. */
  @Cron("20 3 * * *")
  async purge() {
    if (!backgroundEnabled()) {
      return;
    }
    const days = Number(this.config.get<string>("OUTBOX_RETENTION_DAYS") ?? 14) || 14;
    const cutoff = new Date(Date.now() - days * 86_400_000);
    const { count } = await this.prisma.outboxEvent.deleteMany({ where: { dispatchedAt: { lt: cutoff } } });
    if (count) this.logger.log(`outbox.purged count=${count}`);
  }
}
