import { HttpException, Injectable, Logger, UnprocessableEntityException } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import { Prisma } from "@prisma/client";
import { createHash } from "crypto";
import { PrismaService } from "../prisma/prisma.service";

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
export const IDEMPOTENCY_LOCK_MS = 30 * 1000;

export type BeginResult =
  | { kind: "execute" }
  | { kind: "replay"; status: number; body: unknown };

export class RequestInProgressException extends HttpException {
  constructor(readonly retryAfterSeconds: number) {
    super({ statusCode: 409, message: "A request with this Idempotency-Key is still being processed.", error: "Conflict" }, 409);
  }
}

/** Stable JSON: object keys sorted so semantically identical bodies hash identically. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function hashRequest(method: string, path: string, body: unknown): string {
  return createHash("sha256").update(`${method.toUpperCase()}\n${path}\n${canonicalJson(body ?? null)}`).digest("hex");
}

@Injectable()
export class IdempotencyService {
  private readonly logger = new Logger(IdempotencyService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Claims the key. The primary key makes the claim atomic across instances:
   *  - new key                       -> execute
   *  - completed, same request       -> replay the stored response
   *  - completed/in flight, other body -> 422
   *  - in flight, lock still valid   -> 409 + Retry-After
   *  - in flight, lock expired (the first attempt crashed) -> take over the lock and execute
   */
  async begin(scope: string, key: string, method: string, path: string, requestHash: string): Promise<BeginResult> {
    const now = Date.now();
    try {
      await this.prisma.idempotencyKey.create({
        data: {
          scope,
          key,
          method,
          path,
          requestHash,
          lockedUntil: new Date(now + IDEMPOTENCY_LOCK_MS),
          expiresAt: new Date(now + IDEMPOTENCY_TTL_MS)
        }
      });
      return { kind: "execute" };
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
        throw error;
      }
    }

    const row = await this.prisma.idempotencyKey.findUnique({ where: { scope_key: { scope, key } } });
    if (!row) {
      // Expired and purged between the insert and the read: start over.
      return this.begin(scope, key, method, path, requestHash);
    }
    if (row.requestHash !== requestHash) {
      throw new UnprocessableEntityException("Idempotency-Key was already used with a different request.");
    }
    if (row.completedAt && row.status !== null) {
      return { kind: "replay", status: row.status, body: row.responseBody };
    }
    if (row.lockedUntil && row.lockedUntil.getTime() > now) {
      throw new RequestInProgressException(Math.max(1, Math.ceil((row.lockedUntil.getTime() - now) / 1000)));
    }
    const taken = await this.prisma.idempotencyKey.updateMany({
      where: { scope, key, completedAt: null, lockedUntil: row.lockedUntil },
      data: { lockedUntil: new Date(now + IDEMPOTENCY_LOCK_MS) }
    });
    if (taken.count === 1) {
      this.logger.warn(`idempotency.lock_recovered scope=${scope} key=${key}`);
      return { kind: "execute" };
    }
    throw new RequestInProgressException(1);
  }

  async complete(scope: string, key: string, status: number, body: unknown) {
    await this.prisma.idempotencyKey.update({
      where: { scope_key: { scope, key } },
      data: {
        status,
        responseBody: body === undefined ? Prisma.JsonNull : (JSON.parse(JSON.stringify(body)) as Prisma.InputJsonValue),
        completedAt: new Date(),
        lockedUntil: null
      }
    });
  }

  /** The handler failed: release the key so the client can retry with the same key. */
  async release(scope: string, key: string) {
    await this.prisma.idempotencyKey.deleteMany({ where: { scope, key, completedAt: null } });
  }

  @Cron(CronExpression.EVERY_HOUR)
  async purgeExpired(): Promise<number> {
    const result = await this.prisma.idempotencyKey.deleteMany({ where: { expiresAt: { lt: new Date() } } });
    return result.count;
  }
}

