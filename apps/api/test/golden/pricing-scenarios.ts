/**
 * Characterization scenarios for the pricing engine. Each one describes the database state and the request;
 * the recorded output of the ORIGINAL engine is the golden file. The refactor must reproduce it exactly.
 * All times are fixed at midday/early-morning UTC so weekday and time-window logic is deterministic.
 */
export interface PromoFixture {
  id: string;
  status?: "active" | "paused" | "draft" | "expired";
  stackable?: boolean;
  priority?: number;
  rules: { conditions: unknown; actions: Record<string, unknown> };
  schedule?: unknown;
  budgetCap?: number;
  maxDiscount?: number;
  startAt?: string;
  endAt?: string;
  /** Amount already spent against the budget (recorded as redemptions). */
  spent?: number;
}

export interface CouponFixture {
  id: string;
  code: string;
  type: "percent" | "fixed" | "free_delivery";
  value: number;
  minPurchase?: number;
  maxDiscount?: number;
  totalLimit?: number;
  perUserLimit?: number;
  startAt?: string;
  endAt?: string;
  segmentIds?: string[];
  stackable?: boolean;
  isActive?: boolean;
  /** Existing redemptions: by the requesting customer and by someone else. */
  usedByMe?: number;
  usedByOthers?: number;
}

export interface Scenario {
  name: string;
  now: string;
  input: {
    subtotal: number;
    deliveryFee: number;
    itemCount: number;
    channel: string;
    segmentIds: string[];
    couponCode?: string;
  };
  priorOrders?: number;
  safetyCaps?: Record<string, unknown>;
  stackingRules?: Record<string, unknown>;
  promotions?: PromoFixture[];
  coupons?: CouponFixture[];
}

const NOON = "2026-12-09T12:00:00.000Z"; // Wednesday
const EARLY = "2026-12-09T03:30:00.000Z";
const THURSDAY = "2026-12-10T12:00:00.000Z";

const cond = (field: string, operator: string, value: unknown) => ({ field, operator, value });
const all = (...conditions: unknown[]) => ({ logic: "AND", conditions });
const any = (...conditions: unknown[]) => ({ logic: "OR", conditions });
const pct = (id: string, value: number, extra: Partial<PromoFixture> = {}, when: unknown = all()): PromoFixture => ({
  id, stackable: true, rules: { conditions: when, actions: { type: "percent", value } }, ...extra
});
const fixed = (id: string, value: number, extra: Partial<PromoFixture> = {}, when: unknown = all()): PromoFixture => ({
  id, stackable: true, rules: { conditions: when, actions: { type: "fixed", value } }, ...extra
});
const freeDel = (id: string, extra: Partial<PromoFixture> = {}, when: unknown = all()): PromoFixture => ({
  id, stackable: true, rules: { conditions: when, actions: { type: "free_delivery" } }, ...extra
});

const base = (name: string, over: Partial<Omit<Scenario, "input">> & { input?: Partial<Scenario["input"]> } = {}): Scenario => ({
  name,
  now: over.now ?? NOON,
  input: { subtotal: 40, deliveryFee: 5, itemCount: 2, channel: "web", segmentIds: [], ...over.input },
  priorOrders: over.priorOrders ?? 1,
  safetyCaps: over.safetyCaps,
  stackingRules: over.stackingRules,
  promotions: over.promotions,
  coupons: over.coupons
});

const coupon = (over: Partial<CouponFixture> & { id: string; code: string }): CouponFixture => ({
  type: "percent", value: 10, ...over
});

export const SCENARIOS: Scenario[] = [
  // --- no offers
  base("no offers"),
  base("no offers, zero subtotal", { input: { subtotal: 0 } }),

  // --- single percent promotion across subtotals
  ...[0, 5, 19.99, 20, 33.33, 100, 250].map((subtotal) =>
    base(`percent 10 promo, subtotal ${subtotal}`, {
      input: { subtotal },
      promotions: [pct("p-pct10", 10, {}, all(cond("subtotal", ">=", 20)))]
    })
  ),

  // --- action types and caps on a promotion
  base("fixed promo", { promotions: [fixed("p-fix", 7)] }),
  base("free delivery promo", { promotions: [freeDel("p-free")] }),
  base("percent promo with action maxDiscount", { input: { subtotal: 200 }, promotions: [{ ...pct("p-cap", 50), rules: { conditions: all(), actions: { type: "percent", value: 50, maxDiscount: 15 } } }] }),
  base("percent promo with row maxDiscount", { input: { subtotal: 200 }, promotions: [pct("p-rowcap", 50, { maxDiscount: 12 })] }),
  base("fractional percent", { input: { subtotal: 33.33 }, promotions: [pct("p-frac", 12.5)] }),
  base("unknown action type contributes nothing", { promotions: [{ id: "p-weird", stackable: true, rules: { conditions: all(), actions: { type: "mystery", value: 9 } } }] }),

  // --- stacking among promotions
  base("two stackable promos", { promotions: [pct("p-a", 10, { priority: 2 }), fixed("p-b", 3, { priority: 1 })] }),
  base("exclusive beats stackable", { promotions: [pct("p-stack", 10, { priority: 5 }), pct("p-excl", 20, { priority: 1, stackable: false })] }),
  base("two exclusive: first by priority wins", { promotions: [pct("p-e1", 5, { stackable: false, priority: 1 }), pct("p-e2", 30, { stackable: false, priority: 9 })] }),
  base("stackable promos plus free delivery promo", { promotions: [pct("p-s1", 10), freeDel("p-s2")] }),

  // --- conditions
  base("itemCount condition met", { input: { itemCount: 4 }, promotions: [pct("p-items", 10, {}, all(cond("itemCount", ">=", 3)))] }),
  base("itemCount condition not met", { input: { itemCount: 1 }, promotions: [pct("p-items", 10, {}, all(cond("itemCount", ">=", 3)))] }),
  base("channel condition met", { input: { channel: "app" }, promotions: [pct("p-chan", 10, {}, all(cond("channel", "=", "app")))] }),
  base("channel condition not met", { promotions: [pct("p-chan", 10, {}, all(cond("channel", "=", "app")))] }),
  base("first order promo for a new customer", { priorOrders: 0, promotions: [pct("p-first", 15, {}, all(cond("firstOrder", "=", true)))] }),
  base("first order promo for a returning customer", { priorOrders: 3, promotions: [pct("p-first", 15, {}, all(cond("firstOrder", "=", true)))] }),
  base("segment contains, member", { input: { segmentIds: ["seg-vip"] }, promotions: [pct("p-seg", 10, {}, all(cond("segmentIds", "contains", "seg-vip")))] }),
  base("segment contains, non-member", { promotions: [pct("p-seg", 10, {}, all(cond("segmentIds", "contains", "seg-vip")))] }),
  base("channel in list", { input: { channel: "phone" }, promotions: [pct("p-in", 10, {}, all(cond("channel", "in", ["app", "phone"])))] }),
  base("nested OR group, one branch true", { input: { subtotal: 10, itemCount: 9 }, promotions: [pct("p-or", 10, {}, all(any(cond("subtotal", ">", 100), cond("itemCount", ">", 5))))] }),
  base("nested OR group, no branch true", { input: { subtotal: 10, itemCount: 1 }, promotions: [pct("p-or", 10, {}, all(any(cond("subtotal", ">", 100), cond("itemCount", ">", 5))))] }),

  // --- schedule and lifecycle
  base("schedule day match", { promotions: [pct("p-day", 10, { schedule: { days: ["wednesday"] } })] }),
  base("schedule day mismatch", { now: THURSDAY, promotions: [pct("p-day", 10, { schedule: { days: ["wednesday"] } })] }),
  base("time window inside", { promotions: [pct("p-time", 10, { schedule: { timeWindow: { start: "11:00", end: "14:00" } } })] }),
  base("time window outside", { now: EARLY, promotions: [pct("p-time", 10, { schedule: { timeWindow: { start: "11:00", end: "14:00" } } })] }),
  base("promo not started yet", { promotions: [pct("p-future", 10, { startAt: "2027-01-01T00:00:00.000Z" })] }),
  base("promo already ended", { promotions: [pct("p-past", 10, { endAt: "2026-01-01T00:00:00.000Z" })] }),
  base("paused promo ignored", { promotions: [pct("p-paused", 10, { status: "paused" })] }),

  // --- promotion budgets
  base("budget cap not yet reached", { promotions: [pct("p-bud", 10, { budgetCap: 100, spent: 40 })] }),
  base("budget cap reached", { promotions: [pct("p-bud", 10, { budgetCap: 100, spent: 100 })] }),
  base("default budget cap from settings, reached", { safetyCaps: { promotionBudgetCap: 50 }, promotions: [pct("p-bud", 10, { spent: 80 })] }),
  base("default budget cap from settings, not reached", { safetyCaps: { promotionBudgetCap: 50 }, promotions: [pct("p-bud", 10, { spent: 10 })] }),

  // --- coupons
  base("coupon percent", { input: { couponCode: "PCT10" }, coupons: [coupon({ id: "c-pct", code: "PCT10" })] }),
  base("coupon fixed", { input: { couponCode: "FIX5" }, coupons: [coupon({ id: "c-fix", code: "FIX5", type: "fixed", value: 5 })] }),
  base("coupon free delivery", { input: { couponCode: "FREE" }, coupons: [coupon({ id: "c-free", code: "FREE", type: "free_delivery", value: 0 })] }),
  base("coupon with maxDiscount", { input: { subtotal: 200, couponCode: "BIG" }, coupons: [coupon({ id: "c-cap", code: "BIG", value: 50, maxDiscount: 20 })] }),
  base("coupon minPurchase unmet", { input: { subtotal: 15, couponCode: "MIN" }, coupons: [coupon({ id: "c-min", code: "MIN", minPurchase: 30 })] }),
  base("coupon minPurchase met", { input: { subtotal: 45, couponCode: "MIN" }, coupons: [coupon({ id: "c-min", code: "MIN", minPurchase: 30 })] }),
  base("unknown coupon code", { input: { couponCode: "NOPE" }, coupons: [coupon({ id: "c-pct", code: "PCT10" })] }),
  base("inactive coupon", { input: { couponCode: "OFF" }, coupons: [coupon({ id: "c-off", code: "OFF", isActive: false })] }),
  base("expired coupon", { input: { couponCode: "OLD" }, coupons: [coupon({ id: "c-old", code: "OLD", endAt: "2026-01-01T00:00:00.000Z" })] }),
  base("coupon not started", { input: { couponCode: "SOON" }, coupons: [coupon({ id: "c-soon", code: "SOON", startAt: "2027-01-01T00:00:00.000Z" })] }),
  base("coupon segment match", { input: { couponCode: "VIP", segmentIds: ["seg-vip"] }, coupons: [coupon({ id: "c-vip", code: "VIP", segmentIds: ["seg-vip"] })] }),
  base("coupon segment mismatch", { input: { couponCode: "VIP", segmentIds: ["seg-other"] }, coupons: [coupon({ id: "c-vip", code: "VIP", segmentIds: ["seg-vip"] })] }),
  base("coupon total limit reached", { input: { couponCode: "LIM" }, coupons: [coupon({ id: "c-lim", code: "LIM", totalLimit: 3, usedByOthers: 3 })] }),
  base("coupon total limit not reached", { input: { couponCode: "LIM" }, coupons: [coupon({ id: "c-lim", code: "LIM", totalLimit: 3, usedByOthers: 2 })] }),
  base("coupon per-user limit reached", { input: { couponCode: "ONE" }, coupons: [coupon({ id: "c-one", code: "ONE", perUserLimit: 1, usedByMe: 1 })] }),
  base("coupon per-user limit, only others used it", { input: { couponCode: "ONE" }, coupons: [coupon({ id: "c-one", code: "ONE", perUserLimit: 1, usedByOthers: 5 })] }),

  // --- coupon and promotion stacking
  base("stackable coupon plus promo", { input: { couponCode: "PCT10" }, promotions: [pct("p-a", 10)], coupons: [coupon({ id: "c-pct", code: "PCT10" })] }),
  base("non-stackable coupon overrides promos, free delivery stacks", { input: { couponCode: "SOLO" }, promotions: [pct("p-a", 10), freeDel("p-f")], coupons: [coupon({ id: "c-solo", code: "SOLO", stackable: false })] }),
  base("non-stackable coupon overrides promos, free delivery does not stack", { input: { couponCode: "SOLO" }, stackingRules: { freeDeliveryStacks: false }, promotions: [pct("p-a", 10), freeDel("p-f")], coupons: [coupon({ id: "c-solo", code: "SOLO", stackable: false })] }),
  base("non-stackable coupon, overrides disabled", { input: { couponCode: "SOLO" }, stackingRules: { couponOverridesPromotions: false }, promotions: [pct("p-a", 10)], coupons: [coupon({ id: "c-solo", code: "SOLO", stackable: false })] }),
  base("free delivery coupon with free delivery promo", { input: { couponCode: "FREE" }, promotions: [freeDel("p-f")], coupons: [coupon({ id: "c-free", code: "FREE", type: "free_delivery", value: 0 })] }),

  // --- safety caps
  base("order discount cap applied across entries", { input: { subtotal: 100, couponCode: "PCT10" }, safetyCaps: { maxOrderDiscount: 12 }, promotions: [pct("p-a", 10, { priority: 2 }), fixed("p-b", 5, { priority: 1 })], coupons: [coupon({ id: "c-pct", code: "PCT10" })] }),
  base("order discount cap larger than discount", { safetyCaps: { maxOrderDiscount: 999 }, promotions: [pct("p-a", 10)] }),
  base("order discount cap zero means none", { safetyCaps: { maxOrderDiscount: 0 }, promotions: [pct("p-a", 90)] }),
  base("cap exhausted by first entry", { input: { subtotal: 100 }, safetyCaps: { maxOrderDiscount: 10 }, promotions: [pct("p-a", 10, { priority: 2 }), pct("p-b", 10, { priority: 1 })] }),

  // --- discounts larger than the order
  base("fixed discount larger than subtotal", { input: { subtotal: 10 }, promotions: [fixed("p-big", 50)] }),
  base("fixed coupon larger than subtotal plus delivery", { input: { subtotal: 10, couponCode: "HUGE" }, coupons: [coupon({ id: "c-huge", code: "HUGE", type: "fixed", value: 500 })] }),
  base("free delivery with zero fee", { input: { deliveryFee: 0 }, promotions: [freeDel("p-f")] }),
  base("two percent promos stacked to 100 percent", { promotions: [pct("p-a", 60), pct("p-b", 60)] })
];
