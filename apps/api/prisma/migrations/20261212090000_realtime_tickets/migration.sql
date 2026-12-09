-- Phase P6: single-use realtime tickets. Additive: one new table.
-- squawk-ignore-file require-concurrent-index-creation, require-lock-timeout, require-statement-timeout
-- (The index is created on a table created in this same migration, so it is empty.)

-- CreateTable
CREATE TABLE "RealtimeTicket" (
    "tokenHash" TEXT NOT NULL,
    "subjectId" TEXT,
    "role" TEXT,
    "sessionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),

    CONSTRAINT "RealtimeTicket_pkey" PRIMARY KEY ("tokenHash")
);

-- CreateIndex
CREATE INDEX "RealtimeTicket_expiresAt_idx" ON "RealtimeTicket"("expiresAt");

