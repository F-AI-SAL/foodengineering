import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Cron } from "@nestjs/schedule";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { shopCurrency } from "./currency";
import { exponentOf } from "./money";

const INT_MAX = 2147483647;

export interface MoneyVerification {
  ok: boolean;
  /** Rows whose decimal value is set but whose minor twin is still NULL (backfill incomplete or value out of range). */
  missing: Record<string, number>;
  /** Rows where decimal and minor disagree beyond rounding. */
  mismatched: Record<string, number>;
  /** Orders where total != subtotal + fee - discount (in minor units). */
  invariantViolations: number;
}

/**
 * Batched backfill of the *Minor columns for rows written before dual-write, and the verification the
 * contract phase depends on (decimal and minor agree for 7+ consecutive nights).
 */
@Injectable()
export class MoneyBackfillService {
  private readonly logger = new Logger(MoneyBackfillService.name);
  private readonly currency: string;
  private readonly multiplier: Prisma.Sql;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService
  ) {
    this.currency = shopCurrency(config);
    this.multiplier = Prisma.sql`${Math.pow(10, exponentOf(this.currency))}::numeric`;
  }

  /** Runs batches until nothing is left. Safe to re-run and to run while the app is serving traffic. */
  async backfillAll(batchSize = 500): Promise<Record<string, number>> {
    const totals: Record<string, number> = {};
    const steps: Array<[string, (n: number) => Promise<number>]> = [
      ["menuItem", (n) => this.menuItems(n)],
      ["order", (n) => this.orders(n)],
      ["orderItem", (n) => this.orderItems(n)],
      ["coupon", (n) => this.coupons(n)],
      ["redemption", (n) => this.redemptions(n)]
    ];
    for (const [name, run] of steps) {
      totals[name] = 0;
      for (;;) {
        const updated = await run(batchSize);
        totals[name] += updated;
        if (updated === 0) break;
      }
    }
    return totals;
  }

  private menuItems(limit: number) {
    const m = this.multiplier;
    return this.prisma.$executeRaw`
      UPDATE "MenuItem" SET "priceMinor" = ROUND("price" * ${m})::int
      WHERE "id" IN (
        SELECT "id" FROM "MenuItem"
        WHERE "priceMinor" IS NULL AND ABS("price" * ${m}) <= ${INT_MAX}
        ORDER BY "id" LIMIT ${limit})`;
  }

  /**
   * Orders created before P2 only stored "total" (subtotal 0, no fee, no discount), so for those rows the subtotal
   * is derived as total - fee + discount. The currency of legacy rows is the shop currency (the column default is a placeholder).
   */
  private orders(limit: number) {
    const m = this.multiplier;
    const cur = this.currency;
    return this.prisma.$executeRaw`
      UPDATE "Order" SET
        "totalMinor" = ROUND("total" * ${m})::int,
        "deliveryFeeMinor" = ROUND("deliveryFee" * ${m})::int,
        "discountTotalMinor" = ROUND("discountTotal" * ${m})::int,
        "subtotalMinor" = CASE WHEN "subtotal" = 0 AND "total" > 0
            THEN ROUND("total" * ${m})::int - ROUND("deliveryFee" * ${m})::int + ROUND("discountTotal" * ${m})::int
            ELSE ROUND("subtotal" * ${m})::int END,
        "currency" = ${cur}
      WHERE "id" IN (
        SELECT "id" FROM "Order"
        WHERE "totalMinor" IS NULL
          AND ABS("total" * ${m}) <= ${INT_MAX} AND ABS("deliveryFee" * ${m}) <= ${INT_MAX}
          AND ABS("discountTotal" * ${m}) <= ${INT_MAX} AND ABS("subtotal" * ${m}) <= ${INT_MAX}
        ORDER BY "id" LIMIT ${limit})`;
  }

  private orderItems(limit: number) {
    const m = this.multiplier;
    return this.prisma.$executeRaw`
      UPDATE "OrderItem" SET
        "unitPriceMinor" = ROUND("price" * ${m})::int,
        "lineTotalMinor" = ROUND("price" * ${m})::int * "quantity"
      WHERE "id" IN (
        SELECT "id" FROM "OrderItem"
        WHERE "unitPriceMinor" IS NULL AND ABS(ROUND("price" * ${m}) * "quantity") <= ${INT_MAX}
        ORDER BY "id" LIMIT ${limit})`;
  }

  private coupons(limit: number) {
    const m = this.multiplier;
    return this.prisma.$executeRaw`
      UPDATE "Coupon" SET
        "valueMinor" = CASE WHEN "type" = 'fixed' THEN ROUND("value" * ${m})::int END,
        "valueBps" = CASE WHEN "type" = 'percent' THEN ROUND("value" * 100)::int END,
        "minPurchaseMinor" = CASE WHEN "minPurchase" IS NOT NULL THEN ROUND("minPurchase" * ${m})::int END,
        "maxDiscountMinor" = CASE WHEN "maxDiscount" IS NOT NULL THEN ROUND("maxDiscount" * ${m})::int END
      WHERE "id" IN (
        SELECT "id" FROM "Coupon"
        WHERE (("type" = 'fixed' AND "valueMinor" IS NULL AND ABS("value" * ${m}) <= ${INT_MAX})
            OR ("type" = 'percent' AND "valueBps" IS NULL AND ABS("value" * 100) <= ${INT_MAX})
            OR ("minPurchase" IS NOT NULL AND "minPurchaseMinor" IS NULL AND ABS("minPurchase" * ${m}) <= ${INT_MAX})
            OR ("maxDiscount" IS NOT NULL AND "maxDiscountMinor" IS NULL AND ABS("maxDiscount" * ${m}) <= ${INT_MAX}))
        ORDER BY "id" LIMIT ${limit})`;
  }

  private redemptions(limit: number) {
    const m = this.multiplier;
    return this.prisma.$executeRaw`
      UPDATE "Redemption" SET "discountAmountMinor" = ROUND("discountAmount" * ${m})::int
      WHERE "id" IN (
        SELECT "id" FROM "Redemption"
        WHERE "discountAmountMinor" IS NULL AND ABS("discountAmount" * ${m}) <= ${INT_MAX}
        ORDER BY "id" LIMIT ${limit})`;
  }

  async verify(): Promise<MoneyVerification> {
    const m = this.multiplier;
    const one = async (query: Prisma.Sql) => Number((await this.prisma.$queryRaw<{ n: bigint }[]>(query))[0].n);
    const missing = {
      menuItem: await one(Prisma.sql`SELECT count(*) AS n FROM "MenuItem" WHERE "priceMinor" IS NULL`),
      order: await one(Prisma.sql`SELECT count(*) AS n FROM "Order" WHERE "totalMinor" IS NULL`),
      orderItem: await one(Prisma.sql`SELECT count(*) AS n FROM "OrderItem" WHERE "unitPriceMinor" IS NULL`),
      coupon: await one(Prisma.sql`SELECT count(*) AS n FROM "Coupon"
        WHERE ("type" = 'fixed' AND "valueMinor" IS NULL) OR ("type" = 'percent' AND "valueBps" IS NULL)
           OR ("minPurchase" IS NOT NULL AND "minPurchaseMinor" IS NULL) OR ("maxDiscount" IS NOT NULL AND "maxDiscountMinor" IS NULL)`),
      redemption: await one(Prisma.sql`SELECT count(*) AS n FROM "Redemption" WHERE "discountAmountMinor" IS NULL`)
    };
    const mismatched = {
      menuItem: await one(Prisma.sql`SELECT count(*) AS n FROM "MenuItem" WHERE "priceMinor" IS NOT NULL AND ROUND("price" * ${m}) <> "priceMinor"`),
      order: await one(Prisma.sql`SELECT count(*) AS n FROM "Order" WHERE "totalMinor" IS NOT NULL AND ROUND("total" * ${m}) <> "totalMinor"`),
      orderItem: await one(Prisma.sql`SELECT count(*) AS n FROM "OrderItem" WHERE "unitPriceMinor" IS NOT NULL AND ROUND("price" * ${m}) <> "unitPriceMinor"`),
      redemption: await one(Prisma.sql`SELECT count(*) AS n FROM "Redemption" WHERE "discountAmountMinor" IS NOT NULL AND ROUND("discountAmount" * ${m}) <> "discountAmountMinor"`)
    };
    const invariantViolations = await one(Prisma.sql`SELECT count(*) AS n FROM "Order"
      WHERE "subtotalMinor" IS NOT NULL AND "deliveryFeeMinor" IS NOT NULL AND "discountTotalMinor" IS NOT NULL AND "totalMinor" IS NOT NULL
        AND "totalMinor" <> "subtotalMinor" + "deliveryFeeMinor" - "discountTotalMinor"`);
    const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
    return { ok: sum(missing) + sum(mismatched) + invariantViolations === 0, missing, mismatched, invariantViolations };
  }

  /** Nightly. Errors are reported through the normal error channel (Sentry when configured). */
  @Cron("30 2 * * *")
  async nightlyVerification(): Promise<MoneyVerification> {
    await this.backfillAll();
    const result = await this.verify();
    if (result.ok) {
      this.logger.log("money.verify ok");
    } else {
      this.logger.error(`money.verify FAILED ${JSON.stringify(result)}`);
    }
    return result;
  }
}
