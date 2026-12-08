import { Controller, Get, Logger, ServiceUnavailableException } from "@nestjs/common";
import type { HealthResponse } from "@food-engineering/contracts";
import { PrismaService } from "../prisma/prisma.service";
import { Public } from "../auth/public.decorator";
import { NoRateLimit } from "../security/rate-limit";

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

  constructor(private readonly prisma: PrismaService) {}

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
}
