import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { computePrice, type CouponData, type PricingRequest, type PricingResult, type PricingSnapshot } from "./pricing.core";

export type { AppliedDiscount } from "./pricing.core";

export interface PriceOrderInput extends PricingRequest {
  /** Absent for guests: no order history, no per-user coupon usage. */
  customerId?: string | null;
  couponCode?: string;
  /** Fixed clock for tests and for quotes that must be reproducible. Defaults to the current time. */
  now?: Date;
}

/** Loads the offers/settings/usage the engine needs, then delegates to the pure computePrice(). */
@Injectable()
export class PricingService {
  constructor(private readonly prisma: PrismaService) {}

  /** Flat delivery fee in minor units from the "checkout" setting ({ "deliveryFeeMinor": 250 }); 0 when unset or invalid. */
  async deliveryFeeMinor(): Promise<number> {
    const setting = await this.prisma.setting.findUnique({ where: { key: "checkout" } });
    const value = (setting?.valueJson as Record<string, unknown> | undefined)?.deliveryFeeMinor;
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100_000_000 ? value : 0;
  }

  async priceOrder(input: PriceOrderInput): Promise<PricingResult> {
    return computePrice(input, await this.loadSnapshot(input));
  }

  async loadSnapshot(input: Pick<PriceOrderInput, "customerId" | "couponCode" | "now">): Promise<PricingSnapshot> {
    const now = input.now ?? new Date();
    const customerId = input.customerId ?? null;

    const firstOrder = customerId ? (await this.prisma.order.count({ where: { customerId } })) === 0 : false;

    const [safetyCaps, stackingRules] = await Promise.all([
      this.prisma.setting.findUnique({ where: { key: "safety_caps" } }),
      this.prisma.setting.findUnique({ where: { key: "stacking_rules" } })
    ]);
    const caps = safetyCaps?.valueJson as Record<string, unknown> | undefined;
    const stacking = stackingRules?.valueJson as Record<string, unknown> | undefined;

    const promotionRows = await this.prisma.promotion.findMany({
      where: {
        status: "active",
        AND: [{ OR: [{ startAt: null }, { startAt: { lte: now } }] }, { OR: [{ endAt: null }, { endAt: { gte: now } }] }]
      },
      orderBy: { priority: "desc" }
    });

    const spentByPromotion = new Map<string, number>();
    if (promotionRows.length > 0) {
      const spentRows = await this.prisma.redemption.groupBy({
        by: ["promotionId"],
        where: { promotionId: { in: promotionRows.map((promotion) => promotion.id) } },
        _sum: { discountAmount: true }
      });
      for (const row of spentRows) {
        if (typeof row.promotionId === "string") {
          spentByPromotion.set(row.promotionId, Number(row._sum.discountAmount ?? 0));
        }
      }
    }

    return {
      now,
      firstOrder,
      maxOrderDiscount: Number(caps?.maxOrderDiscount ?? 0),
      defaultPromotionBudget: Number(caps?.promotionBudgetCap ?? 0),
      couponOverridesPromotions: Boolean(stacking?.couponOverridesPromotions ?? true),
      freeDeliveryStacks: Boolean(stacking?.freeDeliveryStacks ?? true),
      promotions: promotionRows.map((promotion) => ({
        id: promotion.id,
        stackable: promotion.stackable,
        rulesJson: promotion.rulesJson,
        scheduleJson: promotion.scheduleJson,
        budgetCap: promotion.budgetCap === null ? null : Number(promotion.budgetCap),
        maxDiscount: promotion.maxDiscount === null ? null : Number(promotion.maxDiscount)
      })),
      spentByPromotion,
      coupon: input.couponCode ? await this.loadCoupon(input.couponCode, customerId, now) : null
    };
  }

  private async loadCoupon(code: string, customerId: string | null, now: Date): Promise<CouponData | null> {
    const coupon = await this.prisma.coupon.findFirst({
      where: {
        code,
        isActive: true,
        AND: [{ OR: [{ startAt: null }, { startAt: { lte: now } }] }, { OR: [{ endAt: null }, { endAt: { gte: now } }] }]
      }
    });
    if (!coupon) {
      return null;
    }
    const totalUses = coupon.totalLimit ? await this.prisma.redemption.count({ where: { couponId: coupon.id } }) : 0;
    const userUses =
      coupon.perUserLimit && customerId ? await this.prisma.redemption.count({ where: { couponId: coupon.id, userId: customerId } }) : 0;
    return {
      id: coupon.id,
      type: coupon.type,
      value: Number(coupon.value),
      minPurchase: coupon.minPurchase === null ? null : Number(coupon.minPurchase),
      maxDiscount: coupon.maxDiscount === null ? null : Number(coupon.maxDiscount),
      segmentIds: coupon.segmentIds,
      stackable: coupon.stackable,
      totalLimit: coupon.totalLimit,
      perUserLimit: coupon.perUserLimit,
      totalUses,
      userUses
    };
  }
}
