import * as fc from "fast-check";
import { Money, exponentOf, fromMinor, toColumn, toMinor } from "./money";

describe("toMinor / fromMinor", () => {
  it.each([
    ["19.99", "USD", 1999],
    ["0.005", "USD", 1], // half up
    ["0.004", "USD", 0],
    ["2.675", "USD", 268], // binary floats give 2.67; decimal arithmetic must not
    ["1000", "JPY", 1000],
    ["1.2345", "KWD", 1235],
    ["0", "BDT", 0]
  ])("%s %s -> %i", (amount, currency, expected) => {
    expect(toMinor(amount, currency)).toBe(expected);
  });

  it("is exact for float inputs that are not representable", () => {
    expect(toMinor(1.005, "USD")).toBe(101);
    expect(toMinor(0.1 + 0.2, "USD")).toBe(30);
  });

  it("formats with the currency's exponent", () => {
    expect(fromMinor(1999, "USD")).toBe("19.99");
    expect(fromMinor(5, "USD")).toBe("0.05");
    expect(fromMinor(1000, "JPY")).toBe("1000");
    expect(fromMinor(1235, "KWD")).toBe("1.235");
  });

  it("rejects unknown currencies, non-finite and out-of-range amounts", () => {
    expect(() => exponentOf("XXX")).toThrow();
    expect(() => toMinor("NaN", "USD")).toThrow();
    expect(() => toColumn("30000000.00", "USD")).toThrow(RangeError);
    expect(toColumn("21474836.47", "USD")).toBe(2147483647);
  });

  it("round-trips any cent amount", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 2_000_000_000 }), (minor) => toMinor(fromMinor(minor, "USD"), "USD") === minor)
    );
  });
});

describe("Money", () => {
  const usd = (n: number) => Money.of(n, "USD");

  it("adds, subtracts and floors at zero", () => {
    expect(usd(150).add(usd(50)).minor).toBe(200);
    expect(usd(150).subtract(usd(50)).minor).toBe(100);
    expect(usd(50).subtractFloor(usd(150)).minor).toBe(0);
  });

  it("rejects mixed currencies and fractional quantities", () => {
    expect(() => usd(1).add(Money.of(1, "EUR"))).toThrow(/mismatch/);
    expect(() => usd(1).times(1.5)).toThrow();
  });

  it("percent rounds half up and stays within [0, amount]", () => {
    expect(usd(999).percent(1000).minor).toBe(100); // 99.9 -> 100
    expect(usd(5).percent(1000).minor).toBe(1); // 0.5 -> 1
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1_000_000_000 }), fc.integer({ min: 0, max: 10_000 }), (amount, bps) => {
        const part = usd(amount).percent(bps).minor;
        return part >= 0 && part <= amount;
      })
    );
  });

  it("allocate: parts always sum to the total and are never negative", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000_000 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 1, maxLength: 12 }).filter((w) => w.some((x) => x > 0)),
        (total, weights) => {
          const parts = usd(total).allocate(weights);
          return parts.length === weights.length && parts.every((p) => p.minor >= 0) && parts.reduce((a, p) => a + p.minor, 0) === total;
        }
      )
    );
  });

  it("allocate distributes the remainder deterministically", () => {
    expect(usd(100).allocate([1, 1, 1]).map((m) => m.minor)).toEqual([34, 33, 33]);
    expect(usd(5).allocate([0, 1]).map((m) => m.minor)).toEqual([0, 5]);
  });

  it("allocate validates input", () => {
    expect(() => usd(10).allocate([])).toThrow();
    expect(() => usd(10).allocate([0, 0])).toThrow();
    expect(() => usd(-1).allocate([1])).toThrow();
  });

  it("totals respect the invariant total = subtotal + fee - discount", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1e8 }), fc.integer({ min: 0, max: 1e6 }), fc.integer({ min: 0, max: 1e8 }), (s, f, d) => {
        const discount = usd(d).min(usd(s).add(usd(f)));
        const total = usd(s).add(usd(f)).subtract(discount);
        return total.minor >= 0 && total.minor === s + f - discount.minor;
      })
    );
  });
});

describe("Money edge cases", () => {
  it("builds from decimals and formats", () => {
    expect(Money.fromDecimal("12.34", "USD").minor).toBe(1234);
    expect(Money.zero("JPY").toDecimalString()).toBe("0");
    expect(Money.of(5, "usd").currency).toBe("USD");
    expect(Money.of(1999, "USD").toDecimalString()).toBe("19.99");
  });
  it("multiplies, compares and picks the smaller amount", () => {
    expect(Money.of(250, "USD").times(3).minor).toBe(750);
    expect(Money.of(250, "USD").equals(Money.of(250, "USD"))).toBe(true);
    expect(Money.of(250, "USD").equals(Money.of(250, "EUR"))).toBe(false);
    expect(Money.of(5, "USD").min(Money.of(9, "USD")).minor).toBe(5);
    expect(Money.of(9, "USD").min(Money.of(5, "USD")).minor).toBe(5);
  });
  it("validates inputs", () => {
    expect(() => Money.of(1.5, "USD")).toThrow(RangeError);
    expect(() => Money.of(1, "ZZZ")).toThrow();
    expect(() => fromMinor(1.5, "USD")).toThrow(RangeError);
    expect(() => Money.of(1, "USD").percent(-1)).toThrow(RangeError);
    expect(() => toMinor("1e400", "USD")).toThrow(RangeError);
  });
});
