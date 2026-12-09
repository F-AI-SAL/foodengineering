import * as fc from "fast-check";
import { capApplied, type QuoteApplied } from "./quote.service";

const entry = (amountMinor: number, sourceType: "promotion" | "coupon" = "promotion"): QuoteApplied => ({ sourceType, sourceId: String(amountMinor), amountMinor, freeDelivery: false });

describe("capApplied", () => {
  it("leaves entries alone when under the cap", () => {
    expect(capApplied([entry(100), entry(200)], 500).map((e) => e.amountMinor)).toEqual([100, 200]);
  });
  it("trims entries in order once the cap is reached", () => {
    expect(capApplied([entry(300), entry(300), entry(300)], 500).map((e) => e.amountMinor)).toEqual([300, 200, 0]);
  });
  it("a zero cap removes every discount", () => {
    expect(capApplied([entry(100)], 0).map((e) => e.amountMinor)).toEqual([0]);
  });
  it("sums to min(total, cap) and never grows any entry", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 100_000 }), { maxLength: 8 }), fc.integer({ min: 0, max: 500_000 }), (amounts, cap) => {
        const out = capApplied(amounts.map((a) => entry(a)), cap);
        const total = amounts.reduce((a, b) => a + b, 0);
        return out.reduce((a, e) => a + e.amountMinor, 0) === Math.min(total, cap) && out.every((e, i) => e.amountMinor >= 0 && e.amountMinor <= amounts[i]);
      })
    );
  });
});
