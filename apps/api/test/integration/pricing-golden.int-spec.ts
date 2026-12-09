import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { createTestApp, TestApp } from "./helpers/app";
import { truncateAll } from "./helpers/db";
import { PricingService } from "../../src/pricing/pricing.service";
import { SCENARIOS, Scenario } from "../golden/pricing-scenarios";

const GOLDEN = join(__dirname, "../golden/pricing.golden.json");
const FAKE_ONLY_DATE = ["nextTick", "setImmediate", "clearImmediate", "setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance", "queueMicrotask", "hrtime"] as const;

describe("pricing engine characterization (golden)", () => {
  let ctx: TestApp;
  let pricing: PricingService;
  const golden: Record<string, unknown> = existsSync(GOLDEN) ? JSON.parse(readFileSync(GOLDEN, "utf8")) : {};
  const recorded: Record<string, unknown> = {};

  beforeAll(async () => {
    ctx = await createTestApp();
    pricing = ctx.app.get(PricingService);
  });
  afterAll(async () => {
    if (process.env.UPDATE_GOLDEN === "1") {
      writeFileSync(GOLDEN, `${JSON.stringify(recorded, null, 2)}\n`);
    }
    await ctx.app.close();
  });

  const seed = async (s: Scenario) => {
    const prisma = ctx.prisma;
    await truncateAll(prisma);
    await prisma.user.createMany({
      data: [
        { id: "cust-me", name: "Me", email: "me@example.test", role: "customer", passwordHash: "x" },
        { id: "cust-other", name: "Other", email: "other@example.test", role: "customer", passwordHash: "x" }
      ]
    });
    for (let i = 0; i < (s.priorOrders ?? 0); i += 1) {
      await prisma.order.create({ data: { customerId: "cust-me", deliveryAddress: "a", total: 1 } });
    }
    if (s.safetyCaps) await prisma.setting.create({ data: { key: "safety_caps", valueJson: s.safetyCaps as never } });
    if (s.stackingRules) await prisma.setting.create({ data: { key: "stacking_rules", valueJson: s.stackingRules as never } });
    for (const p of s.promotions ?? []) {
      await prisma.promotion.create({
        data: {
          id: p.id, name: p.id, status: p.status ?? "active", stackable: p.stackable ?? false, priority: p.priority ?? 0,
          rulesJson: p.rules as never, scheduleJson: (p.schedule as never) ?? undefined,
          budgetCap: p.budgetCap ?? null, maxDiscount: p.maxDiscount ?? null,
          startAt: p.startAt ? new Date(p.startAt) : null, endAt: p.endAt ? new Date(p.endAt) : null
        }
      });
      if (p.spent) await prisma.redemption.create({ data: { promotionId: p.id, userId: "cust-other", discountAmount: p.spent } });
    }
    for (const c of s.coupons ?? []) {
      await prisma.coupon.create({
        data: {
          id: c.id, code: c.code, name: c.code, type: c.type, value: c.value,
          minPurchase: c.minPurchase ?? null, maxDiscount: c.maxDiscount ?? null,
          totalLimit: c.totalLimit ?? null, perUserLimit: c.perUserLimit ?? null,
          startAt: c.startAt ? new Date(c.startAt) : null, endAt: c.endAt ? new Date(c.endAt) : null,
          segmentIds: c.segmentIds ?? [], stackable: c.stackable ?? true, isActive: c.isActive ?? true
        }
      });
      for (let i = 0; i < (c.usedByMe ?? 0); i += 1) await prisma.redemption.create({ data: { couponId: c.id, userId: "cust-me", discountAmount: 1 } });
      for (let i = 0; i < (c.usedByOthers ?? 0); i += 1) await prisma.redemption.create({ data: { couponId: c.id, userId: "cust-other", discountAmount: 1 } });
    }
  };

  it("has at least 50 scenarios with unique names", () => {
    expect(SCENARIOS.length).toBeGreaterThanOrEqual(50);
    expect(new Set(SCENARIOS.map((s) => s.name)).size).toBe(SCENARIOS.length);
  });

  it.each(SCENARIOS.map((s) => [s.name, s] as const))("%s", async (_name, scenario) => {
    await seed(scenario);
    jest.useFakeTimers({ now: new Date(scenario.now), doNotFake: [...FAKE_ONLY_DATE] });
    let result;
    try {
      result = await pricing.priceOrder({ customerId: "cust-me", ...scenario.input });
    } finally {
      jest.useRealTimers();
    }
    const plain = JSON.parse(JSON.stringify(result));
    recorded[scenario.name] = plain;
    if (process.env.UPDATE_GOLDEN !== "1") {
      expect(golden[scenario.name]).toBeDefined();
      expect(plain).toEqual(golden[scenario.name]);
    }
  });
});
