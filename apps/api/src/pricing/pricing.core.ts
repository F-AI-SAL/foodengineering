import { evaluateRuleGroup, type RuleSet } from "./rules.engine";
import { isPlainObject } from "./rules.utils";

/** Bump when the rules or their evaluation change in a way that alters prices; stored on every quote and order. */
export const PRICING_VERSION = 1;

export interface PricingContext {
  subtotal: number;
  itemCount: number;
  channel: string;
  segmentIds: string[];
  dayOfWeek: string;
  time: string;
  firstOrder: boolean;
}

export interface AppliedDiscount {
  sourceType: "promotion" | "coupon";
  sourceId: string;
  amount: number;
  freeDelivery?: boolean;
}

export interface PricingRequest {
  subtotal: number;
  deliveryFee: number;
  itemCount: number;
  channel: string;
  segmentIds: string[];
}

/** An active promotion inside its date window, in priority order (the loader does that part). */
export interface PromotionData {
  id: string;
  stackable: boolean;
  rulesJson: unknown;
  scheduleJson: unknown;
  budgetCap: number | null;
  maxDiscount: number | null;
}

export interface CouponData {
  id: string;
  type: "percent" | "fixed" | "free_delivery";
  value: number;
  minPurchase: number | null;
  maxDiscount: number | null;
  segmentIds: unknown;
  stackable: boolean;
  totalLimit: number | null;
  perUserLimit: number | null;
  totalUses: number;
  userUses: number;
}

/** Everything the engine needs that comes from outside the request. Pure input: no I/O below this line. */
export interface PricingSnapshot {
  now: Date;
  firstOrder: boolean;
  maxOrderDiscount: number;
  defaultPromotionBudget: number;
  couponOverridesPromotions: boolean;
  freeDeliveryStacks: boolean;
  promotions: PromotionData[];
  spentByPromotion: ReadonlyMap<string, number>;
  /** The coupon matching the requested code (active, inside its window), or null. */
  coupon: CouponData | null;
}

export interface PricingResult {
  subtotal: number;
  deliveryFee: number;
  discountTotal: number;
  total: number;
  applied: AppliedDiscount[];
}

/**
 * The pricing rules, extracted unchanged from the original service so their behaviour is pinned by the golden
 * characterization tests. Deterministic: the same request and snapshot always give the same result.
 */
export function computePrice(input: PricingRequest, snapshot: PricingSnapshot): PricingResult {
  const { now } = snapshot;
  const dayOfWeek = now.toLocaleDateString("en-US", { weekday: "long" }).toLowerCase();
  const time = now.toISOString().slice(11, 16);

  const context: PricingContext = {
    subtotal: input.subtotal,
    itemCount: input.itemCount,
    channel: input.channel,
    segmentIds: input.segmentIds,
    dayOfWeek,
    time,
    firstOrder: snapshot.firstOrder
  };

  const applicablePromotions = snapshot.promotions.filter((promotion) => {
    const budgetCap = Number(promotion.budgetCap ?? snapshot.defaultPromotionBudget ?? 0);
    if (budgetCap <= 0) {
      return true;
    }
    return (snapshot.spentByPromotion.get(promotion.id) ?? 0) < budgetCap;
  });

  const eligiblePromotions = applicablePromotions.filter((promotion) => {
    const ruleSet = promotion.rulesJson as RuleSet;
    const conditionsMet = evaluateRuleGroup(ruleSet.conditions, context as unknown as Record<string, unknown>);
    return conditionsMet && isScheduleActive(promotion.scheduleJson, context);
  });

  const exclusivePromotion = eligiblePromotions.find((promotion) => !promotion.stackable);
  const promotionsToApply = exclusivePromotion ? [exclusivePromotion] : eligiblePromotions.filter((promotion) => promotion.stackable);

  const applied: AppliedDiscount[] = [];
  let discountTotal = 0;
  let freeDelivery = false;

  for (const promotion of promotionsToApply) {
    const appliedPromotion = applyRuleSet(
      promotion.id,
      "promotion",
      promotion.rulesJson as RuleSet,
      input.subtotal,
      promotion.maxDiscount ? Number(promotion.maxDiscount) : undefined
    );
    discountTotal += appliedPromotion.amount;
    freeDelivery = freeDelivery || Boolean(appliedPromotion.freeDelivery);
    applied.push(appliedPromotion);
  }

  let couponApplied: AppliedDiscount | null = null;
  const coupon = snapshot.coupon;
  if (coupon) {
    let couponEligible = true;
    const couponSegments = Array.isArray(coupon.segmentIds)
      ? coupon.segmentIds.filter((value): value is string => typeof value === "string")
      : [];
    if (couponSegments.length && !couponSegments.some((id) => input.segmentIds.includes(id))) {
      couponEligible = false;
    }
    if (couponEligible && coupon.totalLimit && coupon.totalUses >= Number(coupon.totalLimit)) {
      couponEligible = false;
    }
    if (couponEligible && coupon.perUserLimit && coupon.userUses >= Number(coupon.perUserLimit)) {
      couponEligible = false;
    }

    if (couponEligible) {
      const couponStackable = coupon.stackable !== false;
      if (!couponStackable && snapshot.couponOverridesPromotions) {
        if (snapshot.freeDeliveryStacks) {
          const keepFreeDelivery = applied.filter((entry) => entry.freeDelivery);
          applied.splice(0, applied.length, ...keepFreeDelivery);
        } else {
          applied.splice(0, applied.length);
        }
        discountTotal = applied.reduce((sum, entry) => sum + entry.amount, 0);
        if (!snapshot.freeDeliveryStacks) {
          freeDelivery = false;
        }
      }

      const couponDiscount = applyCoupon(coupon, input.subtotal, freeDelivery);
      couponApplied = couponDiscount;
      if (couponDiscount.sourceType === "coupon") {
        discountTotal += couponDiscount.amount;
        freeDelivery = freeDelivery || Boolean(couponDiscount.freeDelivery);
      }
    }
  }

  if (couponApplied) {
    applied.push(couponApplied);
  }

  const { maxOrderDiscount } = snapshot;
  if (maxOrderDiscount > 0 && discountTotal > maxOrderDiscount) {
    let remaining = maxOrderDiscount;
    for (const entry of applied) {
      if (remaining <= 0) {
        entry.amount = 0;
        continue;
      }
      const nextAmount = Math.min(entry.amount, remaining);
      entry.amount = nextAmount;
      remaining -= nextAmount;
    }
    discountTotal = Math.min(discountTotal, maxOrderDiscount);
  }

  const deliveryFee = freeDelivery ? 0 : input.deliveryFee;
  const total = Math.max(input.subtotal + deliveryFee - discountTotal, 0);

  return { subtotal: input.subtotal, deliveryFee, discountTotal, total, applied };
}

function applyRuleSet(
  sourceId: string,
  sourceType: "promotion" | "coupon",
  ruleSet: RuleSet,
  subtotal: number,
  overrideMaxDiscount?: number
): AppliedDiscount {
  const actions = ruleSet.actions as Record<string, unknown>;
  const type = actions.type as string | undefined;
  const value = Number(actions.value ?? 0);
  const maxDiscount = Math.max(Number(actions.maxDiscount ?? 0), Number(overrideMaxDiscount ?? 0));

  let amount = 0;
  let freeDelivery = false;

  if (type === "percent") {
    amount = (subtotal * value) / 100;
    if (maxDiscount > 0) {
      amount = Math.min(amount, maxDiscount);
    }
  } else if (type === "fixed") {
    amount = value;
  } else if (type === "free_delivery") {
    freeDelivery = true;
  }

  return { sourceId, sourceType, amount, freeDelivery };
}

function applyCoupon(coupon: CouponData, subtotal: number, hasFreeDelivery: boolean): AppliedDiscount {
  if (coupon.minPurchase && subtotal < Number(coupon.minPurchase)) {
    return { sourceId: coupon.id, sourceType: "coupon", amount: 0 };
  }

  let amount = 0;
  let freeDelivery = hasFreeDelivery;

  if (coupon.type === "percent") {
    amount = (subtotal * Number(coupon.value)) / 100;
    if (coupon.maxDiscount) {
      amount = Math.min(amount, Number(coupon.maxDiscount));
    }
  } else if (coupon.type === "fixed") {
    amount = Number(coupon.value);
  } else if (coupon.type === "free_delivery") {
    freeDelivery = true;
  }

  return { sourceId: coupon.id, sourceType: "coupon", amount, freeDelivery };
}

function isScheduleActive(scheduleJson: unknown, context: PricingContext) {
  if (!scheduleJson || !isPlainObject(scheduleJson)) {
    return true;
  }
  const schedule = scheduleJson as { days?: string[]; timeWindow?: { start: string; end: string } };
  if (schedule.days && !schedule.days.includes(context.dayOfWeek)) {
    return false;
  }
  if (schedule.timeWindow) {
    return context.time >= schedule.timeWindow.start && context.time <= schedule.timeWindow.end;
  }
  return true;
}
