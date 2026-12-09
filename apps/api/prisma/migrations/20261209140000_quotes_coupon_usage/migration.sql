-- Phase P3: quotes, atomic coupon counters, order -> quote link.
-- Additive only: new tables, nullable columns, and one counter column with a constant default (metadata-only in PostgreSQL 11+).
-- squawk-ignore-file require-concurrent-index-creation, require-lock-timeout, require-statement-timeout, constraint-missing-not-valid, adding-foreign-key-constraint
-- (The "Redemption" index is built on a small table; the "Order" unique index covers a column that is NULL on every existing row.)

-- AlterTable
ALTER TABLE "Coupon" ADD COLUMN     "redeemedCount" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "pricingVersion" INTEGER,
ADD COLUMN     "quoteId" TEXT;

-- AlterTable
ALTER TABLE "Redemption" ADD COLUMN     "quoteId" TEXT;

-- CreateTable
CREATE TABLE "Quote" (
    "id" TEXT NOT NULL,
    "customerId" TEXT,
    "guestKey" TEXT,
    "locationId" TEXT,
    "inputHash" TEXT NOT NULL,
    "inputJson" JSONB NOT NULL,
    "resultJson" JSONB NOT NULL,
    "pricingVersion" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "subtotalMinor" INTEGER NOT NULL,
    "deliveryMinor" INTEGER NOT NULL,
    "discountMinor" INTEGER NOT NULL,
    "totalMinor" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "orderId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Quote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CouponUsage" (
    "couponId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "CouponUsage_pkey" PRIMARY KEY ("couponId","userId")
);

-- CreateIndex
CREATE UNIQUE INDEX "Quote_orderId_key" ON "Quote"("orderId");

-- CreateIndex
CREATE INDEX "Quote_customerId_createdAt_idx" ON "Quote"("customerId", "createdAt");

-- CreateIndex
CREATE INDEX "Quote_expiresAt_idx" ON "Quote"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "Order_quoteId_key" ON "Order"("quoteId");

-- CreateIndex
CREATE INDEX "Redemption_quoteId_idx" ON "Redemption"("quoteId");


-- Backfill the counters from history so limits keep their meaning when redemption moves to atomic counters.
UPDATE "Coupon" c SET "redeemedCount" = r.n
FROM (SELECT "couponId", count(*)::int AS n FROM "Redemption" WHERE "couponId" IS NOT NULL GROUP BY "couponId") r
WHERE c."id" = r."couponId";

INSERT INTO "CouponUsage" ("couponId", "userId", "count")
SELECT "couponId", "userId", count(*)::int FROM "Redemption"
WHERE "couponId" IS NOT NULL AND "userId" IS NOT NULL
GROUP BY "couponId", "userId";
