import * as fc from "fast-check";
import { PRICING_VERSION, computePrice, type CouponData, type PricingSnapshot, type PromotionData } from "./pricing.core";
import { parsePricingAuthority } from "./pricing-authority";

const NOON = new Date("2026-12-09T12:00:00.000Z");

const promo = (over: Partial<PromotionData> & { id: string; action: Record<string, unknown> }): PromotionData => ({
  stackable: true,
  rulesJson: { conditions: { logic: "AND", conditions: [] }, actions: over.action },
  scheduleJson: null,
  budgetCap: null,
  maxDiscount: null,
  ...over
});

const snapshot = (over: Partial<PricingSnapshot> = {}): PricingSnapshot => ({
  now: NOON,
  firstOrder: false,
  maxOrderDiscount: 0,
  defaultPromotionBudget: 0,
  couponOverridesPromotions: true,
  freeDeliveryStacks: true,
  promotions: [],
  spentByPromotion: new Map(),
  coupon: null,
  ...over
});

const request = { subtotal: 40, deliveryFee: 5, itemCount: 2, channel: "web", segmentIds: [] as string[] };

describe("computePrice", () => {
  it("prices a basket with no offers at subtotal + delivery", () => {
    expect(computePrice(request, snapshot())).toEqual({ subtotal: 40, deliveryFee: 5, discountTotal: 0, total: 45, applied: [] });
  });

  it("is deterministic and does not mutate its snapshot", () => {
    const snap = snapshot({ promotions: [promo({ id: "p", action: { type: "percent", value: 10 } })] });
    const frozen = JSON.stringify(snap.promotions);
    expect(computePrice(request, snap)).toEqual(computePrice(request, snap));
    expect(JSON.stringify(snap.promotions)).toBe(frozen);
  });

  it("exposes a pricing version", () => {
    expect(PRICING_VERSION).toBeGreaterThanOrEqual(1);
  });

  // Random offers: whatever the combination, the invariants the quote layer relies on must hold.
  const actionArb = fc.oneof(
    fc.record({ type: fc.constant("percent"), value: fc.integer({ min: 0, max: 100 }) }),
    fc.record({ type: fc.constant("fixed"), value: fc.integer({ min: 0, max: 200 }) }),
    fc.record({ type: fc.constant("free_delivery") })
  );
  const promoArb = fc.record({ action: actionArb, stackable: fc.boolean() });
  const couponArb: fc.Arbitrary<CouponData | null> = fc.option(
    fc.record({
      id: fc.constant("c"),
      type: fc.constantFrom("percent", "fixed", "free_delivery") as fc.Arbitrary<CouponData["type"]>,
      value: fc.integer({ min: 0, max: 100 }),
      minPurchase: fc.option(fc.integer({ min: 0, max: 100 }), { nil: null }),
      maxDiscount: fc.option(fc.integer({ min: 0, max: 50 }), { nil: null }),
      segmentIds: fc.constant([] as unknown),
      stackable: fc.boolean(),
      totalLimit: fc.constant(null),
      perUserLimit: fc.constant(null),
      totalUses: fc.constant(0),
      userUses: fc.constant(0)
    }),
    { nil: null }
  );

  it("never produces a negative total or discount, and honours the order discount cap", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: 2_000 }),
        fc.array(promoArb, { maxLength: 4 }),
        couponArb,
        fc.integer({ min: 0, max: 300 }),
        fc.boolean(),
        fc.boolean(),
        (subtotalMinor, feeMinor, promos, coupon, cap, overrides, freeStacks) => {
          const req = { ...request, subtotal: subtotalMinor / 100, deliveryFee: feeMinor / 100 };
          const snap = snapshot({
            promotions: promos.map((p, i) => promo({ id: `p${i}`, stackable: p.stackable, action: p.action })),
            coupon,
            maxOrderDiscount: cap,
            couponOverridesPromotions: overrides,
            freeDeliveryStacks: freeStacks
          });
          const out = computePrice(req, snap);
          const sum = out.applied.reduce((acc, entry) => acc + entry.amount, 0);
          return (
            out.total >= 0 &&
            out.discountTotal >= 0 &&
            out.applied.every((entry) => entry.amount >= 0) &&
            (cap === 0 || out.discountTotal <= cap + 1e-9) &&
            (out.deliveryFee === 0 || out.deliveryFee === req.deliveryFee) &&
            Math.abs(sum - out.discountTotal) < 1e-6 &&
            out.subtotal === req.subtotal
          );
        }
      ),
      { numRuns: 300 }
    );
  });

  const rule = (conditions: unknown[], action: Record<string, unknown>, logic: "AND" | "OR" = "AND") => ({ conditions: { logic, conditions }, actions: action });
  const gated = (id: string, conditions: unknown[], over: Partial<PromotionData> = {}): PromotionData => ({
    id, stackable: true, scheduleJson: null, budgetCap: null, maxDiscount: null, rulesJson: rule(conditions, { type: "percent", value: 10 }), ...over
  });

  it("evaluates rule conditions, nested groups and operators", () => {
    const sub = (conditions: unknown[], logic: "AND" | "OR" = "AND") => computePrice(request, snapshot({ promotions: [gated("p", conditions) ].map((p) => ({ ...p, rulesJson: rule(conditions, { type: "percent", value: 10 }, logic) })) })).discountTotal;
    expect(sub([{ field: "subtotal", operator: ">=", value: 40 }])).toBe(4);
    expect(sub([{ field: "subtotal", operator: ">", value: 40 }])).toBe(0);
    expect(sub([{ field: "subtotal", operator: "<=", value: 40 }])).toBe(4);
    expect(sub([{ field: "subtotal", operator: "<", value: 40 }])).toBe(0);
    expect(sub([{ field: "channel", operator: "in", value: ["web", "app"] }])).toBe(4);
    expect(sub([{ field: "channel", operator: "in", value: "web" }])).toBe(0);
    expect(sub([{ field: "channel", operator: "weird", value: "web" }])).toBe(0);
    expect(sub([{ field: "subtotal", operator: ">", value: 99 }, { field: "itemCount", operator: "=", value: 2 }], "OR")).toBe(4);
    expect(sub([{ logic: "OR", conditions: [{ field: "itemCount", operator: "=", value: 9 }, { field: "itemCount", operator: "=", value: 2 }] }])).toBe(4);
    expect(sub([{ field: "segmentIds", operator: "contains", value: "x" }])).toBe(0);
  });

  it("applies schedules by weekday and time window", () => {
    const withSchedule = (scheduleJson: unknown) => computePrice(request, snapshot({ promotions: [gated("p", [], { scheduleJson })] })).discountTotal;
    expect(withSchedule({ days: ["wednesday"] })).toBe(4);
    expect(withSchedule({ days: ["thursday"] })).toBe(0);
    expect(withSchedule({ timeWindow: { start: "11:00", end: "13:00" } })).toBe(4);
    expect(withSchedule({ timeWindow: { start: "13:00", end: "15:00" } })).toBe(0);
    expect(withSchedule("not an object")).toBe(4);
  });

  it("stops promotions whose budget is spent, using the settings default when the row has none", () => {
    const spent = (id: string, amount: number) => new Map([[id, amount]]);
    expect(computePrice(request, snapshot({ promotions: [gated("p", [], { budgetCap: 100 })], spentByPromotion: spent("p", 100) })).discountTotal).toBe(0);
    expect(computePrice(request, snapshot({ promotions: [gated("p", [], { budgetCap: 100 })], spentByPromotion: spent("p", 99) })).discountTotal).toBe(4);
    expect(computePrice(request, snapshot({ defaultPromotionBudget: 50, promotions: [gated("p", [])], spentByPromotion: spent("p", 60) })).discountTotal).toBe(0);
  });

  it("an exclusive promotion replaces stackable ones; a non-stackable coupon replaces promotions but may keep free delivery", () => {
    const stack = gated("s", []);
    const excl = gated("e", [], { stackable: false, rulesJson: rule([], { type: "percent", value: 50 }) });
    expect(computePrice(request, snapshot({ promotions: [stack, excl] })).applied.map((a) => a.sourceId)).toEqual(["e"]);

    const free = gated("f", [], { rulesJson: rule([], { type: "free_delivery" }) });
    const coupon: CouponData = { id: "c", type: "fixed", value: 3, minPurchase: null, maxDiscount: null, segmentIds: [], stackable: false, totalLimit: null, perUserLimit: null, totalUses: 0, userUses: 0 };
    const keep = computePrice(request, snapshot({ promotions: [stack, free], coupon }));
    expect(keep.applied.map((a) => a.sourceId)).toEqual(["f", "c"]);
    expect(keep.deliveryFee).toBe(0);
    const drop = computePrice(request, snapshot({ promotions: [stack, free], coupon, freeDeliveryStacks: false }));
    expect(drop.applied.map((a) => a.sourceId)).toEqual(["c"]);
    expect(drop.deliveryFee).toBe(5);
    expect(computePrice(request, snapshot({ promotions: [stack], coupon, couponOverridesPromotions: false })).discountTotal).toBe(7);
  });

  it("applies coupon minimums, percent caps and segment restrictions", () => {
    const base: CouponData = { id: "c", type: "percent", value: 50, minPurchase: null, maxDiscount: 8, segmentIds: [], stackable: true, totalLimit: null, perUserLimit: null, totalUses: 0, userUses: 0 };
    expect(computePrice(request, snapshot({ coupon: base })).discountTotal).toBe(8);
    expect(computePrice(request, snapshot({ coupon: { ...base, minPurchase: 100 } })).discountTotal).toBe(0);
    expect(computePrice(request, snapshot({ coupon: { ...base, segmentIds: ["vip"] } })).discountTotal).toBe(0);
    expect(computePrice({ ...request, segmentIds: ["vip"] }, snapshot({ coupon: { ...base, segmentIds: ["vip"] } })).discountTotal).toBe(8);
    expect(computePrice(request, snapshot({ coupon: { ...base, type: "free_delivery" } })).deliveryFee).toBe(0);
  });

  it("caps the total discount across entries and a promotion's own maxDiscount", () => {
    const a = gated("a", [], { rulesJson: rule([], { type: "percent", value: 50, maxDiscount: 6 }) });
    const b = gated("b", [], { maxDiscount: 3, rulesJson: rule([], { type: "percent", value: 50 }) });
    expect(computePrice(request, snapshot({ promotions: [a, b] })).discountTotal).toBe(9);
    const capped = computePrice(request, snapshot({ promotions: [a, b], maxOrderDiscount: 7 }));
    expect(capped.applied.map((x) => x.amount)).toEqual([6, 1]);
    expect(capped.discountTotal).toBe(7);
    const exhausted = computePrice(request, snapshot({ promotions: [a, b], maxOrderDiscount: 6 }));
    expect(exhausted.applied.map((x) => x.amount)).toEqual([6, 0]);
  });

  it("per-user and total limits make a coupon ineligible", () => {
    const coupon: CouponData = { id: "c", type: "fixed", value: 5, minPurchase: null, maxDiscount: null, segmentIds: [], stackable: true, totalLimit: 2, perUserLimit: 1, totalUses: 0, userUses: 0 };
    expect(computePrice(request, snapshot({ coupon })).discountTotal).toBe(5);
    expect(computePrice(request, snapshot({ coupon: { ...coupon, totalUses: 2 } })).discountTotal).toBe(0);
    expect(computePrice(request, snapshot({ coupon: { ...coupon, userUses: 1 } })).discountTotal).toBe(0);
  });
});

describe("parsePricingAuthority", () => {
  it("defaults to shadow and validates", () => {
    expect(parsePricingAuthority(undefined)).toBe("shadow");
    expect(parsePricingAuthority("ENFORCE")).toBe("enforce");
    expect(parsePricingAuthority("legacy")).toBe("legacy");
    expect(() => parsePricingAuthority("strict")).toThrow();
  });
});
