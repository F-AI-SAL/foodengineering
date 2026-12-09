import { Controller, Get, Logger, ServiceUnavailableException } from "@nestjs/common";
import type { HealthResponse } from "@food-engineering/contracts";
import { PrismaService } from "../prisma/prisma.service";
import { Public } from "../auth/public.decorator";
import { NoRateLimit } from "../security/rate-limit";
import { JobQueueService } from "../jobs";

export const READINESS_TIMEOUT_MS = 2_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

@Controller("health")
@Public()
@NoRateLimit()
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: JobQueueService
  ) {}

  /** Backwards-compatible endpoint used by existing platform health checks. */
  @Get()
  status(): HealthResponse {
    return { status: "ok", service: "api", timestamp: new Date().toISOString() };
  }

  /** Process is up. No dependencies are checked, so a database outage never restarts the API. */
  @Get("live")
  live() {
    return { status: "ok", timestamp: new Date().toISOString() };
  }

  /** Safe to receive traffic: the database answers within the timeout. Also reports the deployed commit. */
  @Get("ready")
  async ready() {
    const version = process.env.RENDER_GIT_COMMIT ?? process.env.GIT_SHA ?? null;
    try {
      await withTimeout(this.prisma.$queryRaw`SELECT 1`, READINESS_TIMEOUT_MS);
    } catch (error) {
      this.logger.error(`Readiness check failed: ${(error as Error).message}`);
      throw new ServiceUnavailableException({ status: "unavailable", checks: { database: "down" }, version });
    }
    return { status: "ok", checks: { database: "up" }, version, timestamp: new Date().toISOString() };
  }

  /**
   * Queue health for an uptime monitor: 503 when the oldest due job or undispatched outbox event is older than
   * JOB_QUEUE_AGE_ALERT_SECONDS (default 300), or when jobs are dead. This is the "queue age alert".
   */
  @Get("queue")
  async queueHealth() {
    const threshold = Number(process.env.JOB_QUEUE_AGE_ALERT_SECONDS) > 0 ? Number(process.env.JOB_QUEUE_AGE_ALERT_SECONDS) : 300;
    const s = await this.queue.stats();
    const breached = s.oldestDueAgeSeconds > threshold || s.outboxOldestAgeSeconds > threshold || s.dead > 0 || s.outboxFailed > 0;
    const body = { status: breached ? "degraded" : "ok", thresholdSeconds: threshold, ...s };
    if (breached) {
      throw new ServiceUnavailableException(body);
    }
    return body;
  }
}
