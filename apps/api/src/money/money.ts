import { Prisma } from "@prisma/client";

/** ISO 4217 minor-unit exponents. Not everything has two decimals; never hardcode 100. */
const EXPONENTS: Record<string, number> = {
  USD: 2, EUR: 2, GBP: 2, BDT: 2, INR: 2, AED: 2, SGD: 2, MYR: 2, CAD: 2, AUD: 2,
  JPY: 0, KRW: 0, VND: 0,
  KWD: 3, BHD: 3, OMR: 3
};

export const MAX_COLUMN_MINOR = 2_147_483_647; // Postgres INTEGER

export function exponentOf(currency: string): number {
  const exponent = EXPONENTS[currency.toUpperCase()];
  if (exponent === undefined) {
    throw new Error(`Unsupported currency "${currency}". Add its ISO 4217 exponent to money.ts.`);
  }
  return exponent;
}

export type DecimalLike = number | string | Prisma.Decimal;

/**
 * Converts a decimal amount to integer minor units. Policy: round half up (away from zero for positives)
 * using exact decimal arithmetic, never binary floats.
 */
export function toMinor(amount: DecimalLike, currency: string): number {
  const exponent = exponentOf(currency);
  const decimal = new Prisma.Decimal(amount);
  if (!decimal.isFinite()) {
    throw new RangeError("Amount must be finite.");
  }
  const minor = decimal.mul(new Prisma.Decimal(10).pow(exponent)).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber();
  if (!Number.isSafeInteger(minor)) {
    throw new RangeError("Amount is too large.");
  }
  return minor;
}

/** Same as toMinor but guarantees the value fits the INTEGER column. */
export function toColumn(amount: DecimalLike, currency: string): number {
  const minor = toMinor(amount, currency);
  if (Math.abs(minor) > MAX_COLUMN_MINOR) {
    throw new RangeError("Amount exceeds the storable range.");
  }
  return minor;
}

/** Decimal string with exactly `exponent` places, e.g. fromMinor(1999, "USD") === "19.99". */
export function fromMinor(minor: number, currency: string): string {
  if (!Number.isInteger(minor)) {
    throw new RangeError("Minor units must be an integer.");
  }
  return new Prisma.Decimal(minor).div(new Prisma.Decimal(10).pow(exponentOf(currency))).toFixed(exponentOf(currency));
}

/** Immutable integer money. All arithmetic stays in integers; division rounds half up (explicit policy). */
export class Money {
  private constructor(
    readonly minor: number,
    readonly currency: string
  ) {}

  static of(minor: number, currency: string): Money {
    exponentOf(currency);
    if (!Number.isSafeInteger(minor)) {
      throw new RangeError("Minor units must be a safe integer.");
    }
    return new Money(minor, currency.toUpperCase());
  }

  static fromDecimal(amount: DecimalLike, currency: string): Money {
    return Money.of(toMinor(amount, currency), currency);
  }

  static zero(currency: string): Money {
    return Money.of(0, currency);
  }

  add(other: Money): Money {
    this.assertSame(other);
    return Money.of(this.minor + other.minor, this.currency);
  }

  subtract(other: Money): Money {
    this.assertSame(other);
    return Money.of(this.minor - other.minor, this.currency);
  }

  /** Never goes below zero: used for "total after discounts". */
  subtractFloor(other: Money): Money {
    const result = this.subtract(other);
    return result.minor < 0 ? Money.zero(this.currency) : result;
  }

  times(quantity: number): Money {
    if (!Number.isInteger(quantity)) {
      throw new RangeError("Quantity must be an integer.");
    }
    return Money.of(this.minor * quantity, this.currency);
  }

  /** Percentage in basis points (1% = 100 bps), rounded half up. */
  percent(bps: number): Money {
    if (!Number.isInteger(bps) || bps < 0) {
      throw new RangeError("Basis points must be a non-negative integer.");
    }
    return Money.of(Math.floor((this.minor * bps + 5_000) / 10_000), this.currency);
  }

  min(other: Money): Money {
    this.assertSame(other);
    return this.minor <= other.minor ? this : other;
  }

  /**
   * Splits into parts proportional to `weights` so the parts always sum exactly to the total
   * (largest-remainder method; ties go to the earlier part). Only for non-negative amounts and weights.
   */
  allocate(weights: number[]): Money[] {
    if (this.minor < 0 || weights.length === 0 || weights.some((w) => !Number.isInteger(w) || w < 0)) {
      throw new RangeError("allocate needs a non-negative amount and non-negative integer weights.");
    }
    const sum = weights.reduce((a, b) => a + b, 0);
    if (sum === 0) {
      throw new RangeError("At least one weight must be positive.");
    }
    const shares = weights.map((w) => Math.floor((this.minor * w) / sum));
    let remainder = this.minor - shares.reduce((a, b) => a + b, 0);
    const order = weights
      .map((w, index) => ({ index, fraction: (this.minor * w) % sum }))
      .sort((a, b) => b.fraction - a.fraction || a.index - b.index);
    for (const { index } of order) {
      if (remainder === 0) break;
      shares[index] += 1;
      remainder -= 1;
    }
    return shares.map((minor) => Money.of(minor, this.currency));
  }

  equals(other: Money): boolean {
    return this.currency === other.currency && this.minor === other.minor;
  }

  toDecimalString(): string {
    return fromMinor(this.minor, this.currency);
  }

  private assertSame(other: Money) {
    if (other.currency !== this.currency) {
      throw new Error(`Currency mismatch: ${this.currency} vs ${other.currency}`);
    }
  }
}
