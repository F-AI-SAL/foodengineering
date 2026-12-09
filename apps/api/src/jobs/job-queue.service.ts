import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "crypto";
import { PrismaService } from "../prisma/prisma.service";
import { ClaimedJob, JobInput } from "./job.types";

type Db = PrismaService | Prisma.TransactionClient;

export interface QueueStats {
  queued: number;
  running: number;
  dead: number;
  /** Age in seconds of the oldest job that is due now and not yet running; 0 when nothing waits. */
  oldestDueAgeSeconds: number;
  /** Running jobs whose lock expired: their worker is presumed dead. */
  stuckRunning: number;
  outboxPending: number;
  outboxOldestAgeSeconds: number;
  outboxFailed: number;
}

/**
 * Postgres-backed queue. All time comparisons use the application clock (passed as parameters) so they agree with
 * the values Prisma writes; claims use FOR UPDATE SKIP LOCKED so concurrent workers never take the same job.
 */
@Injectable()
export class JobQueueService {
  constructor(private readonly prisma: PrismaService) {}

  /** Pass a transaction client to make the job part of the caller's transaction (it commits or rolls back with it). */
  async enqueue(db: Db, input: JobInput): Promise<{ id: string; created: boolean }> {
    const id = randomUUID();
    const rows = await db.$queryRaw<{ id: string }[]>`
      INSERT INTO "Job" ("id", "queue", "type", "payload", "dedupeKey", "runAt", "maxAttempts")
      VALUES (${id}, ${input.queue ?? "default"}, ${input.type}, ${JSON.stringify(input.payload)}::jsonb,
              ${input.dedupeKey ?? null}, ${input.runAt ?? new Date()}, ${input.maxAttempts ?? 8})
      ON CONFLICT ("dedupeKey") DO NOTHING
      RETURNING "id"`;
    return rows.length ? { id, created: true } : { id: "", created: false };
  }

  /** Claims up to `limit` due jobs for `workerId`. A job whose lock expired (crashed worker) is claimable again. */
  async claim(workerId: string, limit: number, visibilityMs: number, now = new Date()): Promise<ClaimedJob[]> {
    // A job that keeps killing its worker must not loop forever: expired lock + attempts exhausted => dead.
    await this.prisma.$executeRaw`
      UPDATE "Job" SET "status" = 'dead', "lockedBy" = NULL, "lockedUntil" = NULL, "completedAt" = ${now},
                       "lastError" = 'lock expired after the last allowed attempt (worker crashed?)'
      WHERE "status" = 'running' AND "lockedUntil" < ${now} AND "attempts" >= "maxAttempts"`;
    const until = new Date(now.getTime() + visibilityMs);
    const rows = await this.prisma.$queryRaw<ClaimedJob[]>`
      UPDATE "Job" SET "status" = 'running', "lockedBy" = ${workerId}, "lockedUntil" = ${until}, "attempts" = "attempts" + 1
      WHERE "id" IN (
        SELECT "id" FROM "Job"
        WHERE ("status" = 'queued' AND "runAt" <= ${now}) OR ("status" = 'running' AND "lockedUntil" < ${now})
        ORDER BY "runAt", "createdAt"
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED)
      RETURNING "id", "queue", "type", "payload", "attempts", "maxAttempts"`;
    return rows;
  }

  /** Fenced on lockedBy: a worker that lost its lock cannot overwrite the outcome of the worker that took over. */
  async complete(id: string, workerId: string, scrub: boolean, now = new Date()): Promise<boolean> {
    const n = scrub
      ? await this.prisma.$executeRaw`
          UPDATE "Job" SET "status" = 'succeeded', "completedAt" = ${now}, "lockedBy" = NULL, "lockedUntil" = NULL,
                           "lastError" = NULL, "payload" = '{}'::jsonb
          WHERE "id" = ${id} AND "lockedBy" = ${workerId} AND "status" = 'running'`
      : await this.prisma.$executeRaw`
          UPDATE "Job" SET "status" = 'succeeded', "completedAt" = ${now}, "lockedBy" = NULL, "lockedUntil" = NULL,
                           "lastError" = NULL
          WHERE "id" = ${id} AND "lockedBy" = ${workerId} AND "status" = 'running'`;
    return n === 1;
  }

  /** Schedules a retry, or buries the job when `dead` is set or attempts are exhausted. */
  async fail(job: ClaimedJob, workerId: string, error: string, retryAt: Date, opts: { dead?: boolean } = {}, now = new Date()): Promise<"retry" | "dead" | "lost"> {
    const dead = opts.dead === true || job.attempts >= job.maxAttempts;
    const message = error.slice(0, 1000);
    const n = dead
      ? await this.prisma.$executeRaw`
          UPDATE "Job" SET "status" = 'dead', "completedAt" = ${now}, "lockedBy" = NULL, "lockedUntil" = NULL, "lastError" = ${message}
          WHERE "id" = ${job.id} AND "lockedBy" = ${workerId} AND "status" = 'running'`
      : await this.prisma.$executeRaw`
          UPDATE "Job" SET "status" = 'queued', "runAt" = ${retryAt}, "lockedBy" = NULL, "lockedUntil" = NULL, "lastError" = ${message}
          WHERE "id" = ${job.id} AND "lockedBy" = ${workerId} AND "status" = 'running'`;
    return n !== 1 ? "lost" : dead ? "dead" : "retry";
  }

  /** Puts the job back without consuming the attempt this claim added. */
  async defer(job: ClaimedJob, workerId: string, runAt: Date, reason: string): Promise<boolean> {
    const n = await this.prisma.$executeRaw`
      UPDATE "Job" SET "status" = 'queued', "runAt" = ${runAt}, "attempts" = GREATEST("attempts" - 1, 0),
                       "lockedBy" = NULL, "lockedUntil" = NULL, "lastError" = ${reason.slice(0, 1000)}
      WHERE "id" = ${job.id} AND "lockedBy" = ${workerId} AND "status" = 'running'`;
    return n === 1;
  }

  /** Re-queues dead jobs (operator action after fixing the cause). Returns how many. */
  async retryDead(type?: string, now = new Date()): Promise<number> {
    return type
      ? this.prisma.$executeRaw`UPDATE "Job" SET "status" = 'queued', "runAt" = ${now}, "attempts" = 0, "completedAt" = NULL WHERE "status" = 'dead' AND "type" = ${type}`
      : this.prisma.$executeRaw`UPDATE "Job" SET "status" = 'queued', "runAt" = ${now}, "attempts" = 0, "completedAt" = NULL WHERE "status" = 'dead'`;
  }

  async stats(now = new Date()): Promise<QueueStats> {
    const [jobs] = await this.prisma.$queryRaw<
      { queued: bigint; running: bigint; dead: bigint; stuck: bigint; oldest: Date | null }[]
    >`
      SELECT count(*) FILTER (WHERE "status" = 'queued') AS queued,
             count(*) FILTER (WHERE "status" = 'running') AS running,
             count(*) FILTER (WHERE "status" = 'dead') AS dead,
             count(*) FILTER (WHERE "status" = 'running' AND "lockedUntil" < ${now}) AS stuck,
             min("runAt") FILTER (WHERE ("status" = 'queued' AND "runAt" <= ${now}) OR ("status" = 'running' AND "lockedUntil" < ${now})) AS oldest
      FROM "Job" WHERE "status" IN ('queued', 'running', 'dead')`;
    const [outbox] = await this.prisma.$queryRaw<{ pending: bigint; failed: bigint; oldest: Date | null }[]>`
      SELECT count(*) FILTER (WHERE "attempts" < 10) AS pending,
             count(*) FILTER (WHERE "attempts" >= 10) AS failed,
             min("createdAt") FILTER (WHERE "attempts" < 10) AS oldest
      FROM "OutboxEvent" WHERE "dispatchedAt" IS NULL`;
    const age = (d: Date | null) => (d ? Math.max(0, Math.floor((now.getTime() - d.getTime()) / 1000)) : 0);
    return {
      queued: Number(jobs.queued),
      running: Number(jobs.running),
      dead: Number(jobs.dead),
      stuckRunning: Number(jobs.stuck),
      oldestDueAgeSeconds: age(jobs.oldest),
      outboxPending: Number(outbox.pending),
      outboxFailed: Number(outbox.failed),
      outboxOldestAgeSeconds: age(outbox.oldest)
    };
  }

  /** Housekeeping: delete finished jobs, and returns the counts. */
  async purge(olderThan: Date): Promise<number> {
    return this.prisma.$executeRaw`DELETE FROM "Job" WHERE "status" = 'succeeded' AND "completedAt" < ${olderThan}`;
  }
}
