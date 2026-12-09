import * as request from "supertest";
import { randomUUID } from "crypto";
import { createTestApp, TestApp } from "./helpers/app";
import { bearer } from "./helpers/auth";
import { truncateAll } from "./helpers/db";
import { MenuGateway } from "../../src/menu/menu.gateway";
import { MoneyBackfillService } from "../../src/money/money-backfill.service";

describe("money: dual-write, backfill and verification (integration)", () => {
  let ctx: TestApp;
  const http = () => request(ctx.app.getHttpServer());
  const admin = () => bearer("admin");

  beforeAll(async () => {
    ctx = await createTestApp();
    // There is no WebSocket server under supertest; the broadcast is irrelevant to these tests.
    jest.spyOn(ctx.app.get(MenuGateway), "broadcastMenuUpdate").mockImplementation(() => undefined);
  });
  beforeEach(() => truncateAll(ctx.prisma));
  afterAll(() => ctx.app.close());

  describe("dual-write", () => {
    const menuBody = (price: number) => ({
      name: "Pizza", description: "d", price, category: "main", image: "/x.png", available: true, prepTime: 10, tags: []
    });

    it("menu items write priceMinor on create and update", async () => {
      const created = await http().post("/menu").set("Authorization", admin()).send(menuBody(12.345));
      expect(created.status).toBe(201);
      expect(created.body.priceMinor).toBe(1235);
      const updated = await http().patch(`/menu/${created.body.id}`).set("Authorization", admin()).send({ price: 7.5 }).expect(200);
      expect(updated.body.priceMinor).toBe(750);
      const untouched = await http().patch(`/menu/${created.body.id}`).set("Authorization", admin()).send({ name: "Renamed" }).expect(200);
      expect(untouched.body.priceMinor).toBe(750);
    });

    it("coupons store minor units for fixed and basis points for percent", async () => {
      const fixed = await http().post("/coupons").set("Authorization", admin()).send({ name: "f", type: "fixed", isPublic: true, value: 5, minPurchase: 20, maxDiscount: 5 });
      expect(fixed.status).toBe(201);
      expect(fixed.body).toMatchObject({ valueMinor: 500, valueBps: null, minPurchaseMinor: 2000, maxDiscountMinor: 500 });
      const pct = await http().post("/coupons").set("Authorization", admin()).send({ name: "p", type: "percent", isPublic: true, value: 12.5 }).expect(201);
      expect(pct.body).toMatchObject({ valueMinor: null, valueBps: 1250, minPurchaseMinor: null });

      // Changing only the type recomputes from the stored value.
      const flipped = await http().patch(`/coupons/${pct.body.id}`).set("Authorization", admin()).send({ type: "fixed" }).expect(200);
      expect(flipped.body).toMatchObject({ valueMinor: 1250, valueBps: null });
      // Updating an unrelated field leaves the money columns alone.
      const renamed = await http().patch(`/coupons/${fixed.body.id}`).set("Authorization", admin()).send({ name: "g" }).expect(200);
      expect(renamed.body).toMatchObject({ valueMinor: 500, minPurchaseMinor: 2000 });
    });
  });

  describe("backfill and verification", () => {
    const seedLegacy = async () => {
      const user = await ctx.prisma.user.create({ data: { name: "C", email: "c@example.test", role: "customer", passwordHash: "x" } });
      await ctx.prisma.menuItem.create({
        data: { name: "Old", description: "d", price: "4.995", category: "c", image: "i", prepTime: 1, tags: [] }
      });
      const order = await ctx.prisma.order.create({
        data: {
          customerId: user.id,
          deliveryAddress: "a",
          total: "25.50", // legacy create path: subtotal 0, no fee, no discount
          items: { create: [{ name: "x", quantity: 3, price: "8.50" }] }
        }
      });
      const coupon = await ctx.prisma.coupon.create({
        data: { name: "c", code: "OLD1", type: "fixed", value: "3.25", minPurchase: "10", maxDiscount: "3.25" }
      });
      const pct = await ctx.prisma.coupon.create({ data: { name: "p", code: "OLD2", type: "percent", value: "7.5" } });
      await ctx.prisma.redemption.create({ data: { couponId: coupon.id, orderId: order.id, userId: user.id, discountAmount: "3.25" } });
      return { order, coupon, pct };
    };

    it("starts out unverified, backfills every table, then verifies clean", async () => {
      await seedLegacy();
      const service = ctx.app.get(MoneyBackfillService);
      const before = await service.verify();
      expect(before.ok).toBe(false);
      expect(before.missing).toMatchObject({ menuItem: 1, order: 1, orderItem: 1, coupon: 2, redemption: 1 });

      const totals = await service.backfillAll(1); // batch size 1 exercises the loop
      expect(totals).toEqual({ menuItem: 1, order: 1, orderItem: 1, coupon: 2, redemption: 1 });

      const after = await service.verify();
      expect(after).toEqual({
        ok: true,
        missing: { menuItem: 0, order: 0, orderItem: 0, coupon: 0, redemption: 0 },
        mismatched: { menuItem: 0, order: 0, orderItem: 0, redemption: 0 },
        invariantViolations: 0
      });

      const [menu] = await ctx.prisma.menuItem.findMany();
      expect(menu.priceMinor).toBe(500); // 4.995 rounds half up
      const order = await ctx.prisma.order.findFirstOrThrow({ include: { items: true } });
      expect(order).toMatchObject({ totalMinor: 2550, subtotalMinor: 2550, deliveryFeeMinor: 0, discountTotalMinor: 0, currency: "USD" });
      expect(order.items[0]).toMatchObject({ unitPriceMinor: 850, lineTotalMinor: 2550 });
      const coupons = await ctx.prisma.coupon.findMany({ orderBy: { code: "asc" } });
      expect(coupons[0]).toMatchObject({ valueMinor: 325, valueBps: null, minPurchaseMinor: 1000, maxDiscountMinor: 325 });
      expect(coupons[1]).toMatchObject({ valueMinor: null, valueBps: 750 });
      expect((await ctx.prisma.redemption.findFirstOrThrow()).discountAmountMinor).toBe(325);
    });

    it("is idempotent and does not touch rows that are already dual-written", async () => {
      await seedLegacy();
      const service = ctx.app.get(MoneyBackfillService);
      await service.backfillAll();
      const again = await service.backfillAll();
      expect(again).toEqual({ menuItem: 0, order: 0, orderItem: 0, coupon: 0, redemption: 0 });
    });

    it("detects drift between decimal and minor columns", async () => {
      await seedLegacy();
      const service = ctx.app.get(MoneyBackfillService);
      await service.backfillAll();
      await ctx.prisma.menuItem.updateMany({ data: { priceMinor: 1 } });
      await ctx.prisma.redemption.updateMany({ data: { discountAmountMinor: 1 } });
      const result = await service.verify();
      expect(result.ok).toBe(false);
      expect(result.mismatched).toMatchObject({ menuItem: 1, redemption: 1 });
    });

    it("rejects rows that break the order invariant (the NOT VALID check applies to new writes)", async () => {
      const user = await ctx.prisma.user.create({ data: { name: "C", email: "c2@example.test", role: "customer", passwordHash: "x" } });
      await expect(
        ctx.prisma.order.create({
          data: { customerId: user.id, deliveryAddress: "a", total: 10, subtotalMinor: 1000, deliveryFeeMinor: 0, discountTotalMinor: 0, totalMinor: 999 }
        })
      ).rejects.toThrow();
    });

    it("leaves out-of-range amounts unbackfilled and reports them instead of failing the batch", async () => {
      await ctx.prisma.menuItem.create({ data: { name: "Huge", description: "d", price: "99999999.99", category: "c", image: "i", prepTime: 1, tags: [] } });
      await ctx.prisma.menuItem.create({ data: { name: "Fine", description: "d", price: "1.00", category: "c", image: "i", prepTime: 1, tags: [] } });
      const service = ctx.app.get(MoneyBackfillService);
      const totals = await service.backfillAll();
      expect(totals.menuItem).toBe(1);
      const result = await service.verify();
      expect(result.ok).toBe(false);
      expect(result.missing.menuItem).toBe(1);
    });
  });

  it("backfilled legacy orders get a synthetic first event from the migration only (new schema has none for ad-hoc rows)", async () => {
    // Orders inserted directly (bypassing the service) have no events; the migration backfills real legacy rows.
    const user = await ctx.prisma.user.create({ data: { name: "C", email: `${randomUUID()}@example.test`, role: "customer", passwordHash: "x" } });
    const order = await ctx.prisma.order.create({ data: { customerId: user.id, deliveryAddress: "a", total: 1 } });
    expect(await ctx.prisma.orderEvent.count({ where: { orderId: order.id } })).toBe(0);
  });
});
