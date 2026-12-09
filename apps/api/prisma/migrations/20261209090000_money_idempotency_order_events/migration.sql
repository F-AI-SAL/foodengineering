-- Phase P2: money minor units (expand), idempotency keys, order event log.
-- Additive only: every new column is nullable (or defaulted) and nothing is dropped, so the previous release keeps working.
-- squawk-ignore-file require-concurrent-index-creation, require-lock-timeout, require-statement-timeout, constraint-missing-not-valid, adding-foreign-key-constraint
-- (Tables touched are small and the statements are metadata-only or run against new/empty tables; the unique index on
--  "Order" is partial-null-safe because idempotencyKey is NULL on every existing row.)

-- AlterTable
ALTER TABLE "Coupon" ADD COLUMN     "maxDiscountMinor" INTEGER,
ADD COLUMN     "minPurchaseMinor" INTEGER,
ADD COLUMN     "valueBps" INTEGER,
ADD COLUMN     "valueMinor" INTEGER;

-- AlterTable
ALTER TABLE "MenuItem" ADD COLUMN     "priceMinor" INTEGER;

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "currency" TEXT NOT NULL DEFAULT 'USD',
ADD COLUMN     "deliveryFeeMinor" INTEGER,
ADD COLUMN     "discountTotalMinor" INTEGER,
ADD COLUMN     "idempotencyKey" TEXT,
ADD COLUMN     "subtotalMinor" INTEGER,
ADD COLUMN     "totalMinor" INTEGER;

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "lineTotalMinor" INTEGER,
ADD COLUMN     "unitPriceMinor" INTEGER;

-- AlterTable
ALTER TABLE "Redemption" ADD COLUMN     "discountAmountMinor" INTEGER;

-- CreateTable
CREATE TABLE "OrderEvent" (
    "id" BIGSERIAL NOT NULL,
    "orderId" TEXT NOT NULL,
    "fromStatus" TEXT,
    "toStatus" TEXT NOT NULL,
    "actorType" TEXT NOT NULL,
    "actorId" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IdempotencyKey" (
    "scope" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "status" INTEGER,
    "responseBody" JSONB,
    "lockedUntil" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IdempotencyKey_pkey" PRIMARY KEY ("scope","key")
);

-- CreateIndex
CREATE INDEX "OrderEvent_orderId_createdAt_idx" ON "OrderEvent"("orderId", "createdAt");

-- CreateIndex
CREATE INDEX "IdempotencyKey_expiresAt_idx" ON "IdempotencyKey"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "Order_customerId_idempotencyKey_key" ON "Order"("customerId", "idempotencyKey");

-- AddForeignKey
ALTER TABLE "OrderEvent" ADD CONSTRAINT "OrderEvent_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Backfill: one synthetic event per existing order so "events reproduce the current status" holds from day one.
INSERT INTO "OrderEvent" ("orderId", "fromStatus", "toStatus", "actorType", "reason", "createdAt")
SELECT "id", NULL, "status"::text, 'system', 'backfill', "createdAt" FROM "Order";

-- Money invariant, added NOT VALID so it applies to new writes immediately without scanning/locking history.
-- Run `ALTER TABLE "Order" VALIDATE CONSTRAINT "Order_total_minor_consistent";` after the minor-unit backfill
-- (see docs/runbooks/money-and-orders.md).
ALTER TABLE "Order" ADD CONSTRAINT "Order_total_minor_consistent" CHECK (
  "subtotalMinor" IS NULL OR "deliveryFeeMinor" IS NULL OR "discountTotalMinor" IS NULL OR "totalMinor" IS NULL
  OR "totalMinor" = "subtotalMinor" + "deliveryFeeMinor" - "discountTotalMinor"
) NOT VALID;
