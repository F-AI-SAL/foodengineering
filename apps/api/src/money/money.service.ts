import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma } from "@prisma/client";
import { shopCurrency } from "./currency";
import { DecimalLike, toColumn } from "./money";

const defined = <T>(value: T | null | undefined): value is T => value !== undefined && value !== null;

/**
 * Dual-write helpers for the expand phase: whenever a service writes a decimal money field it also writes the
 * integer minor-unit twin, computed with exact decimal arithmetic. Reads still use the decimal columns.
 */
@Injectable()
export class MoneyService {
  readonly currency: string;

  constructor(config: ConfigService) {
    this.currency = shopCurrency(config);
  }

  minor(amount: DecimalLike): number {
    return toColumn(amount, this.currency);
  }

  menuItem(price: DecimalLike | undefined) {
    return defined(price) ? { priceMinor: this.minor(price) } : {};
  }

  /** Percent coupons store basis points; fixed coupons store minor units; free delivery stores neither. */
  coupon(input: {
    type?: string;
    value?: DecimalLike | null;
    minPurchase?: DecimalLike | null;
    maxDiscount?: DecimalLike | null;
  }) {
    const out: { valueMinor?: number | null; valueBps?: number | null; minPurchaseMinor?: number | null; maxDiscountMinor?: number | null } = {};
    if (defined(input.value) && input.type === "fixed") {
      out.valueMinor = this.minor(input.value);
      out.valueBps = null;
    } else if (defined(input.value) && input.type === "percent") {
      out.valueBps = new Prisma.Decimal(input.value).mul(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber();
      out.valueMinor = null;
    }
    if (input.minPurchase !== undefined) {
      out.minPurchaseMinor = defined(input.minPurchase) ? this.minor(input.minPurchase) : null;
    }
    if (input.maxDiscount !== undefined) {
      out.maxDiscountMinor = defined(input.maxDiscount) ? this.minor(input.maxDiscount) : null;
    }
    return out;
  }

  redemption(amount: DecimalLike) {
    return { discountAmountMinor: this.minor(amount) };
  }

  /** Order columns for an order that only knows its total (legacy create path): subtotal = total, no fee, no discount. */
  orderFromTotal(total: DecimalLike) {
    const totalMinor = this.minor(total);
    return { subtotalMinor: totalMinor, deliveryFeeMinor: 0, discountTotalMinor: 0, totalMinor, currency: this.currency };
  }

  orderItem(unitPrice: DecimalLike, quantity: number) {
    const unitPriceMinor = this.minor(unitPrice);
    const lineTotalMinor = unitPriceMinor * quantity;
    if (!Number.isSafeInteger(lineTotalMinor) || Math.abs(lineTotalMinor) > 2_147_483_647) {
      throw new RangeError("Line total exceeds the storable range.");
    }
    return { unitPriceMinor, lineTotalMinor };
  }
}
