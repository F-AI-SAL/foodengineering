import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { randomUUID } from "crypto";
import { hostname } from "os";
import { retryDelayMs } from "./backoff";
import { JobQueueService } from "./job-queue.service";
import { JobRegistry } from "./job-registry";
import { backgroundEnabled } from "./process-role";
import { ClaimedJob, DeferJob, PermanentJobError } from "./job.types";

export interface RunResult {
  claimed: number;
  succeeded: number;
  retried: number;
  dead: number;
  deferred: number;
  lost: number;
}

@Injectable()
export class JobWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(JobWorker.name);
  readonly workerId = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  private stopping = false;
  private loop?: Promise<void>;
  private wake?: () => void;
  private lastAlertAt = 0;

  constructor(
    private readonly queue: JobQueueService,
    private readonly registry: JobRegistry,
    private readonly config: ConfigService
  ) {}

  private num(key: string, fallback: number): number {
    const v = Number(this.config.get<string>(key) ?? process.env[key]);
    return Number.isFinite(v) && v > 0 ? v : fallback;
  }

  onApplicationBootstrap() {
    if (!backgroundEnabled()) {
      return;
    }
    this.logger.log(`job worker ${this.workerId} started`);
    this.loop = this.run();
  }

  async onModuleDestroy() {
    this.stopping = true;
    this.wake?.();
    await this.loop;
  }

  /** Claims and executes one batch. Exposed so tests (and a future CLI) can drive the worker deterministically. */
  async runOnce(now = new Date()): Promise<RunResult> {
    const result: RunResult = { claimed: 0, succeeded: 0, retried: 0, dead: 0, deferred: 0, lost: 0 };
    const jobs = await this.queue.claim(this.workerId, this.num("JOB_CONCURRENCY", 5), this.num("JOB_VISIBILITY_MS", 120_000), now);
    result.claimed = jobs.length;
    await Promise.all(jobs.map((job) => this.execute(job, result)));
    return result;
  }

  private async execute(job: ClaimedJob, result: RunResult): Promise<void> {
    const entry = this.registry.get(job.type);
    try {
      if (!entry) {
        throw new Error(`No handler registered for job type "${job.type}"`);
      }
      await entry.handler(job);
      const ok = await this.queue.complete(job.id, this.workerId, entry.options.scrubOnSuccess === true);
      if (ok) {
        result.succeeded++;
      } else {
        result.lost++;
        this.logger.warn(`job.lock_lost id=${job.id} type=${job.type}: another worker took over; this outcome was discarded`);
      }
    } catch (error) {
      await this.handleFailure(job, error, result);
    }
  }

  private async handleFailure(job: ClaimedJob, error: unknown, result: RunResult) {
    if (error instanceof DeferJob) {
      await this.queue.defer(job, this.workerId, new Date(Date.now() + error.delayMs), error.message);
      result.deferred++;
      return;
    }
    const message = (error as Error)?.message ?? String(error);
    const permanent = error instanceof PermanentJobError;
    const retryAt = new Date(Date.now() + retryDelayMs(job.attempts));
    const outcome = await this.queue.fail(job, this.workerId, message, retryAt, { dead: permanent });
    if (outcome === "dead") {
      result.dead++;
      this.logger.error(`job.dead id=${job.id} type=${job.type} attempts=${job.attempts}: ${message}`);
    } else if (outcome === "retry") {
      result.retried++;
      this.logger.warn(`job.retry id=${job.id} type=${job.type} attempt=${job.attempts}/${job.maxAttempts}: ${message}`);
    } else {
      result.lost++;
    }
  }

  private async run() {
    const pollMs = this.num("JOB_POLL_MS", 1000);
    while (!this.stopping) {
      let busy = false;
      try {
        busy = (await this.runOnce()).claimed > 0;
        await this.checkQueueAge();
      } catch (error) {
        this.logger.error(`job worker iteration failed: ${(error as Error).message}`);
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

  /** The alert: a structured error line (picked up by log-based alerting / Sentry) at most once a minute while breached. */
  private async checkQueueAge() {
    if (Date.now() - this.lastAlertAt < 60_000) {
      return;
    }
    const threshold = this.num("JOB_QUEUE_AGE_ALERT_SECONDS", 300);
    const s = await this.queue.stats();
    if (s.oldestDueAgeSeconds > threshold || s.outboxOldestAgeSeconds > threshold || s.dead > 0 || s.outboxFailed > 0) {
      this.lastAlertAt = Date.now();
      this.logger.error(
        `queue.alert oldestDueAgeSeconds=${s.oldestDueAgeSeconds} outboxOldestAgeSeconds=${s.outboxOldestAgeSeconds} dead=${s.dead} outboxFailed=${s.outboxFailed} stuckRunning=${s.stuckRunning} threshold=${threshold}`
      );
    }
  }
}
