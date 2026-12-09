import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Cron } from "@nestjs/schedule";
import { createHash, randomBytes } from "crypto";
import { backgroundEnabled } from "../jobs";
import { PrismaService } from "../prisma/prisma.service";
import { Subject } from "./channels";

const hash = (raw: string) => createHash("sha256").update(raw).digest("hex");

/** Clamp to a sane window: long enough for one network round trip, short enough that a leaked URL is useless. */
export function ticketTtlSeconds(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.min(120, Math.max(5, Math.floor(n))) : 30;
}

/**
 * Tickets replace long-lived tokens in WebSocket URLs. A ticket is random, lives for seconds, is stored only as a hash,
 * and can be redeemed once (the redemption is a conditional UPDATE, so two sockets cannot share it).
 */
@Injectable()
export class TicketService {
  private readonly ttlSeconds: number;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService
  ) {
    this.ttlSeconds = ticketTtlSeconds(config.get<string>("REALTIME_TICKET_TTL_SECONDS") ?? process.env.REALTIME_TICKET_TTL_SECONDS);
  }

  async issue(subject: { id: string | null; role: string | null; sessionId?: string | null }, now = new Date()) {
    const raw = randomBytes(32).toString("base64url");
    await this.prisma.realtimeTicket.create({
      data: {
        tokenHash: hash(raw),
        subjectId: subject.id,
        role: subject.role,
        sessionId: subject.sessionId ?? null,
        expiresAt: new Date(now.getTime() + this.ttlSeconds * 1000)
      }
    });
    return { ticket: raw, expiresInSeconds: this.ttlSeconds };
  }

  /** Returns the subject the ticket was issued to, or null if unknown, expired or already used. */
  async redeem(raw: string, now = new Date()): Promise<Subject | null> {
    if (!raw || raw.length > 200) return null;
    const rows = await this.prisma.$queryRaw<{ subjectId: string | null; role: string | null }[]>`
      UPDATE "RealtimeTicket" SET "usedAt" = ${now}
      WHERE "tokenHash" = ${hash(raw)} AND "usedAt" IS NULL AND "expiresAt" > ${now}
      RETURNING "subjectId", "role"`;
    return rows.length ? { id: rows[0].subjectId, role: rows[0].role } : null;
  }

  @Cron("*/15 * * * *")
  async purge(now = new Date()): Promise<number> {
    if (!backgroundEnabled()) return 0;
    const { count } = await this.prisma.realtimeTicket.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 3_600_000) } } });
    return count;
  }
}
