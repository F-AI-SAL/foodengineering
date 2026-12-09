import { Injectable, Logger, UnauthorizedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { Cron, CronExpression } from "@nestjs/schedule";
import type { Session, User } from "@prisma/client";
import { createHash, randomBytes } from "crypto";
import { PrismaService } from "../../prisma/prisma.service";

const DAY_MS = 86_400_000;

export const hashToken = (raw: string) => createHash("sha256").update(raw).digest("hex");

export interface ClientContext {
  ip?: string;
  userAgent?: string;
}

export interface IssuedSession {
  session: Session;
  user: Pick<User, "id" | "email" | "role" | "name">;
  accessToken: string;
  refreshToken: string;
  accessMaxAgeMs: number;
  refreshMaxAgeMs: number;
}

/** Parses "10m", "2h", "30s" or a bare number of seconds. */
export function ttlToMs(value: string): number {
  const match = /^(\d+)\s*(ms|s|m|h|d)?$/.exec(value.trim());
  if (!match) {
    throw new Error(`Invalid duration: ${value}`);
  }
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: DAY_MS }[match[2] ?? "s"]!;
  return Number(match[1]) * unit;
}

@Injectable()
export class SessionService {
  private readonly logger = new Logger(SessionService.name);
  private readonly accessTtlMs: number;
  private readonly refreshTtlMs: number;
  private readonly absoluteTtlMs: number;
  private readonly reuseGraceMs: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    config: ConfigService
  ) {
    this.accessTtlMs = ttlToMs(config.get<string>("ACCESS_TOKEN_TTL") ?? "10m");
    this.refreshTtlMs = Number(config.get<string>("REFRESH_TOKEN_TTL_DAYS") ?? 14) * DAY_MS;
    this.absoluteTtlMs = Number(config.get<string>("SESSION_ABSOLUTE_TTL_DAYS") ?? 30) * DAY_MS;
    this.reuseGraceMs = Number(config.get<string>("REFRESH_REUSE_GRACE_MS") ?? 10_000);
  }

  async create(user: Pick<User, "id" | "email" | "role" | "name">, context: ClientContext, mfaVerified: boolean): Promise<IssuedSession> {
    const now = Date.now();
    const familyExpiresAt = new Date(now + this.absoluteTtlMs);
    return this.insert(user, {
      familyId: randomBytes(16).toString("hex"),
      familyExpiresAt,
      expiresAt: new Date(Math.min(now + this.refreshTtlMs, familyExpiresAt.getTime())),
      mfaVerified,
      context
    });
  }

  /**
   * Exchanges a refresh token for a new session in the same family (the old one is retired).
   * Presenting an already-rotated token outside the grace window means it was stolen or replayed, so the whole family is revoked.
   */
  async rotate(rawRefreshToken: string, context: ClientContext): Promise<IssuedSession> {
    const current = await this.prisma.session.findUnique({
      where: { refreshTokenHash: hashToken(rawRefreshToken) },
      include: { user: true }
    });
    if (!current) {
      throw new UnauthorizedException("Invalid session.");
    }

    const now = new Date();
    if (current.revokedAt) {
      const rotatedRecently = now.getTime() - current.revokedAt.getTime() <= this.reuseGraceMs;
      if (current.replacedById && !rotatedRecently) {
        await this.revokeFamily(current.familyId);
        this.logger.warn(`session.refresh_reuse_detected user=${current.userId} family=${current.familyId}`);
      }
      throw new UnauthorizedException("Invalid session.");
    }
    if (current.expiresAt <= now || current.familyExpiresAt <= now) {
      throw new UnauthorizedException("Session expired.");
    }

    const claimed = await this.prisma.session.updateMany({
      where: { id: current.id, revokedAt: null },
      data: { revokedAt: now, lastUsedAt: now }
    });
    if (claimed.count !== 1) {
      throw new UnauthorizedException("Invalid session."); // lost a concurrent refresh race
    }

    const issued = await this.insert(current.user, {
      familyId: current.familyId,
      familyExpiresAt: current.familyExpiresAt,
      expiresAt: new Date(Math.min(now.getTime() + this.refreshTtlMs, current.familyExpiresAt.getTime())),
      mfaVerified: current.mfaVerified,
      context
    });
    await this.prisma.session.update({ where: { id: current.id }, data: { replacedById: issued.session.id } });
    return issued;
  }

  /** Revokes the family a refresh token belongs to. Unknown tokens are ignored. */
  async revokeByRefreshToken(rawRefreshToken: string): Promise<void> {
    const session = await this.prisma.session.findUnique({ where: { refreshTokenHash: hashToken(rawRefreshToken) } });
    if (session) {
      await this.revokeFamily(session.familyId);
    }
  }

  revokeFamily(familyId: string) {
    return this.prisma.session.updateMany({ where: { familyId, revokedAt: null }, data: { revokedAt: new Date() } });
  }

  revokeAllForUser(userId: string) {
    return this.prisma.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
  }

  /** Short-lived access token for the WebSocket handshake, where cookies are not available. */
  async issueWebSocketToken(payload: { sub: string; role: string; email: string; sid?: string }) {
    const expiresInSeconds = 120;
    const token = await this.jwt.signAsync({ ...payload, typ: "access" }, { expiresIn: expiresInSeconds });
    return { token, expiresInSeconds };
  }

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async purgeExpired(): Promise<number> {
    const cutoff = new Date(Date.now() - 7 * DAY_MS);
    const result = await this.prisma.session.deleteMany({
      where: { OR: [{ expiresAt: { lt: cutoff } }, { revokedAt: { lt: cutoff } }] }
    });
    return result.count;
  }

  private async insert(
    user: Pick<User, "id" | "email" | "role" | "name">,
    params: { familyId: string; familyExpiresAt: Date; expiresAt: Date; mfaVerified: boolean; context: ClientContext }
  ): Promise<IssuedSession> {
    const refreshToken = randomBytes(32).toString("base64url");
    const session = await this.prisma.session.create({
      data: {
        userId: user.id,
        refreshTokenHash: hashToken(refreshToken),
        familyId: params.familyId,
        familyExpiresAt: params.familyExpiresAt,
        expiresAt: params.expiresAt,
        mfaVerified: params.mfaVerified,
        ip: params.context.ip?.slice(0, 64),
        userAgent: params.context.userAgent?.slice(0, 256)
      }
    });
    const accessToken = await this.jwt.signAsync(
      { sub: user.id, role: user.role, email: user.email, sid: session.id, typ: "access", mfa: params.mfaVerified },
      { expiresIn: Math.floor(this.accessTtlMs / 1000) }
    );
    return {
      session,
      user,
      accessToken,
      refreshToken,
      accessMaxAgeMs: this.accessTtlMs,
      refreshMaxAgeMs: params.expiresAt.getTime() - Date.now()
    };
  }
}
