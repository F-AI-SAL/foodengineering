import * as request from "supertest";
import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
import { createTestApp, TestApp } from "./helpers/app";
import { bearer } from "./helpers/auth";
import { truncateAll } from "./helpers/db";

describe("server-authoritative checkout (integration)", () => {
  let ctx: TestApp;
  const http = () => request(ctx.app.getHttpServer());

  const mkUser = (id: string, role: "customer" | "rider" | "admin" = "customer") =>
    ctx.prisma.user.create({ data: { id, name: id, email: `${id}@example.test`, role, passwordHash: "x" } });
  const mkItem = (over: { name?: string; priceMinor?: number; available?: boolean } = {}) => {
    const priceMinor = over.priceMinor ?? 1000;
    return ctx.prisma.menuItem.create({
      data: {
        id: randomUUID(), name: over.name ?? `Item ${randomUUID().slice(0, 6)}`, description: "d", price: (priceMinor / 100).toFixed(2),
        priceMinor, category: "c", image: "i", prepTime: 1, tags: [], available: over.available ?? true
      }
    });
  };
  const mkCoupon = (over: Record<string, unknown> = {}) =>
    ctx.prisma.coupon.create({ data: { id: randomUUID(), name: "c", code: `C${randomUUID().slice(0, 8)}`, type: "percent", value: 10, ...over } as never });
  const delivery = { type: "delivery", address: "1 Main St" };
  const as = (id: string) => bearer("customer", id);

  const quote = (body: Record<string, unknown>, auth?: string) => {
    const req = http().post("/v1/checkout/quotes");
    if (auth) req.set("Authorization", auth);
    return req.send(body);
  };
  const order = (quoteId: string, auth: string, key: string = randomUUID()) =>
    http().post("/v1/orders").set("Authorization", auth).set("Idempotency-Key", key).send({ quoteId });

  beforeAll(async () => {
    ctx = await createTestApp();
    await ctx.app.listen(0); // one real socket: supertest would otherwise open a server per call under parallel load
  });
  beforeEach(() => truncateAll(ctx.prisma));
  afterAll(() => ctx.app.close());

  describe("quotes", () => {
    it("prices from the catalogue, merges duplicate lines and ignores everything the client could claim", async () => {
      const burger = await mkItem({ name: "Burger", priceMinor: 999 });
      const fries = await mkItem({ name: "Fries", priceMinor: 350 });
      const res = await quote({
        items: [{ menuItemId: burger.id, quantity: 1 }, { menuItemId: fries.id, quantity: 2 }, { menuItemId: burger.id, quantity: 1 }],
        fulfilment: delivery
      }).expect(201);
      expect(res.body).toMatchObject({ currency: "USD", subtotalMinor: 2698, deliveryMinor: 0, discountMinor: 0, totalMinor: 2698, pricingVersion: 1 });
      expect(res.body.lines).toHaveLength(2);
      expect(res.body.lines.find((l: { name: string }) => l.name === "Burger")).toMatchObject({ quantity: 2, unitPriceMinor: 999, lineTotalMinor: 1998 });
      expect(new Date(res.body.expiresAt).getTime()).toBeGreaterThan(Date.now());
      const row = await ctx.prisma.quote.findUniqueOrThrow({ where: { id: res.body.id } });
      expect(row).toMatchObject({ totalMinor: 2698, customerId: null, consumedAt: null });
    });

    it("rejects tampered payloads", async () => {
      const item = await mkItem();
      const ok = { items: [{ menuItemId: item.id, quantity: 1 }], fulfilment: delivery };
      // Client-supplied amounts or identity are not part of the contract at all.
      for (const extra of [{ total: 1 }, { price: 1 }, { customerId: "someone" }, { discount: 100 }]) {
        await quote({ ...ok, ...extra }).expect(400);
      }
      await quote({ ...ok, items: [{ menuItemId: item.id, quantity: 1, price: 0.01 }] }).expect(400);
      for (const quantity of [0, -1, 1.5, 51, "many"]) {
        await quote({ ...ok, items: [{ menuItemId: item.id, quantity }] }).expect(400);
      }
      await quote({ ...ok, items: [{ menuItemId: "not-a-uuid", quantity: 1 }] }).expect(400);
      await quote({ ...ok, items: [] }).expect(400);
      await quote({ ...ok, fulfilment: { type: "delivery" } }).expect(400);
      await quote({ ...ok, fulfilment: { type: "teleport" } }).expect(400);
      // Merged quantities beyond the per-item limit.
      await quote({ ...ok, items: [{ menuItemId: item.id, quantity: 30 }, { menuItemId: item.id, quantity: 30 }] }).expect(422);
    });

    it("rejects unknown and unavailable items with the offending ids", async () => {
      const gone = await mkItem({ available: false });
      const res = await quote({ items: [{ menuItemId: gone.id, quantity: 1 }, { menuItemId: randomUUID(), quantity: 1 }], fulfilment: delivery }).expect(422);
      expect(res.body.code).toBe("items_unavailable");
      expect(res.body.unavailable).toHaveLength(2);
    });

    it("charges the delivery fee for delivery only", async () => {
      await ctx.prisma.setting.create({ data: { key: "checkout", valueJson: { deliveryFeeMinor: 250 } } });
      const item = await mkItem({ priceMinor: 1000 });
      const items = [{ menuItemId: item.id, quantity: 1 }];
      expect((await quote({ items, fulfilment: delivery }).expect(201)).body).toMatchObject({ deliveryMinor: 250, totalMinor: 1250 });
      expect((await quote({ items, fulfilment: { type: "pickup" } }).expect(201)).body).toMatchObject({ deliveryMinor: 0, totalMinor: 1000 });
    });

    it("applies a valid coupon and reports when one did not apply", async () => {
      const item = await mkItem({ priceMinor: 2000 });
      const coupon = await mkCoupon({ value: 10 });
      const items = [{ menuItemId: item.id, quantity: 1 }];
      const applied = (await quote({ items, fulfilment: delivery, couponCode: coupon.code }).expect(201)).body;
      expect(applied).toMatchObject({ discountMinor: 200, totalMinor: 1800, couponApplied: true });
      expect(applied.applied).toEqual([{ sourceType: "coupon", sourceId: coupon.id, amountMinor: 200, freeDelivery: false }]);
      const none = (await quote({ items, fulfilment: delivery, couponCode: "NOSUCHCODE" }).expect(201)).body;
      expect(none).toMatchObject({ discountMinor: 0, totalMinor: 2000, couponApplied: false });
    });

    it("never discounts below zero and keeps total = subtotal + delivery - discount", async () => {
      await ctx.prisma.setting.create({ data: { key: "checkout", valueJson: { deliveryFeeMinor: 300 } } });
      const item = await mkItem({ priceMinor: 1000 });
      // A fixed coupon value is in currency units: 5 means 5.00.
      const coupon = await mkCoupon({ type: "fixed", value: 5 });
      const body = (await quote({ items: [{ menuItemId: item.id, quantity: 1 }], fulfilment: delivery, couponCode: coupon.code }).expect(201)).body;
      expect(body).toMatchObject({ subtotalMinor: 1000, deliveryMinor: 300, discountMinor: 500, totalMinor: 800 });
      const huge = await mkCoupon({ type: "fixed", value: 5000 });
      const capped = (await quote({ items: [{ menuItemId: item.id, quantity: 1 }], fulfilment: delivery, couponCode: huge.code }).expect(201)).body;
      expect(capped.discountMinor).toBe(1300);
      expect(capped.totalMinor).toBe(0);
      expect(capped.subtotalMinor + capped.deliveryMinor - capped.discountMinor).toBe(capped.totalMinor);
    });

    it("free delivery removes the fee", async () => {
      await ctx.prisma.setting.create({ data: { key: "checkout", valueJson: { deliveryFeeMinor: 300 } } });
      const item = await mkItem({ priceMinor: 1000 });
      const coupon = await mkCoupon({ type: "free_delivery", value: 0 });
      const body = (await quote({ items: [{ menuItemId: item.id, quantity: 1 }], fulfilment: delivery, couponCode: coupon.code }).expect(201)).body;
      expect(body).toMatchObject({ deliveryMinor: 0, totalMinor: 1000, couponApplied: true });
    });

    it("treats a bad token as anonymous instead of failing", async () => {
      const item = await mkItem();
      await quote({ items: [{ menuItemId: item.id, quantity: 1 }], fulfilment: delivery }, "Bearer not.a.token").expect(201);
    });

    it("binds the quote to the signed-in customer and gives first-order offers only to identified customers", async () => {
      await mkUser("cust-new");
      await ctx.prisma.promotion.create({
        data: {
          name: "welcome", status: "active", stackable: true,
          rulesJson: { conditions: { logic: "AND", conditions: [{ field: "firstOrder", operator: "=", value: true }] }, actions: { type: "percent", value: 10 } }
        }
      });
      const item = await mkItem({ priceMinor: 2000 });
      const body = { items: [{ menuItemId: item.id, quantity: 1 }], fulfilment: delivery };
      const asCustomer = (await quote(body, as("cust-new")).expect(201)).body;
      expect(asCustomer.discountMinor).toBe(200);
      expect((await ctx.prisma.quote.findUniqueOrThrow({ where: { id: asCustomer.id } })).customerId).toBe("cust-new");
      expect((await quote(body).expect(201)).body.discountMinor).toBe(0);
    });
  });

  describe("creating orders from quotes", () => {
    const setup = async (couponOver?: Record<string, unknown>) => {
      await mkUser("cust-1");
      const item = await mkItem({ priceMinor: 2000 });
      const coupon = couponOver ? await mkCoupon(couponOver) : null;
      const q = (await quote({ items: [{ menuItemId: item.id, quantity: 2 }], fulfilment: delivery, couponCode: coupon?.code }, as("cust-1")).expect(201)).body;
      return { item, coupon, q };
    };

    it("creates the order exactly as quoted, redeems the coupon and records the event", async () => {
      const { coupon, q } = await setup({ value: 10 });
      const res = await order(q.id, as("cust-1")).expect(201);
      expect(res.body).toMatchObject({ customerId: "cust-1", totalMinor: 3600, subtotalMinor: 4000, discountTotalMinor: 400, deliveryFeeMinor: 0, quoteId: q.id, pricingVersion: 1, status: "pending" });
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0]).toMatchObject({ quantity: 2, unitPriceMinor: 2000, lineTotalMinor: 4000 });
      expect(String(res.body.total)).toBe("36");

      const saved = await ctx.prisma.quote.findUniqueOrThrow({ where: { id: q.id } });
      expect(saved.orderId).toBe(res.body.id);
      expect(saved.consumedAt).not.toBeNull();
      expect(await ctx.prisma.redemption.findMany({ where: { orderId: res.body.id } })).toMatchObject([{ couponId: coupon!.id, userId: "cust-1", discountAmountMinor: 400, quoteId: q.id }]);
      expect((await ctx.prisma.coupon.findUniqueOrThrow({ where: { id: coupon!.id } })).redeemedCount).toBe(1);
      expect(await ctx.prisma.couponUsage.findUniqueOrThrow({ where: { couponId_userId: { couponId: coupon!.id, userId: "cust-1" } } })).toMatchObject({ count: 1 });
      expect(await ctx.prisma.orderEvent.findMany({ where: { orderId: res.body.id } })).toMatchObject([{ toStatus: "pending", actorId: "cust-1", reason: "created" }]);
    });

    it("a quote can be used once: another key conflicts, the same key replays", async () => {
      const { q } = await setup();
      const key = randomUUID();
      const first = await order(q.id, as("cust-1"), key).expect(201);
      const replay = await order(q.id, as("cust-1"), key).expect(201);
      expect(replay.body.id).toBe(first.body.id);
      const again = await order(q.id, as("cust-1")).expect(409);
      expect(again.body.code).toBe("quote_consumed");
      expect(await ctx.prisma.order.count()).toBe(1);
    });

    it("refuses expired quotes", async () => {
      const { q } = await setup();
      await ctx.prisma.quote.update({ where: { id: q.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      const res = await order(q.id, as("cust-1")).expect(410);
      expect(res.body.code).toBe("quote_expired");
      expect(await ctx.prisma.order.count()).toBe(0);
    });

    it("does not reveal or allow another customer's quote", async () => {
      const { q } = await setup();
      await mkUser("cust-2");
      await order(q.id, as("cust-2")).expect(404);
      await order(randomUUID(), as("cust-1")).expect(404);
      expect(await ctx.prisma.order.count()).toBe(0);
    });

    it("lets a signed-in customer adopt a guest quote", async () => {
      await mkUser("cust-1");
      const item = await mkItem();
      const q = (await quote({ items: [{ menuItemId: item.id, quantity: 1 }], fulfilment: delivery }).expect(201)).body;
      const res = await order(q.id, as("cust-1")).expect(201);
      expect(res.body.customerId).toBe("cust-1");
    });

    it("requires a session, an allowed role and an Idempotency-Key", async () => {
      const { q } = await setup();
      await http().post("/v1/orders").set("Idempotency-Key", randomUUID()).send({ quoteId: q.id }).expect(401);
      await order(q.id, bearer("rider", "r1")).expect(403);
      await http().post("/v1/orders").set("Authorization", as("cust-1")).send({ quoteId: q.id }).expect(400);
      await http().post("/v1/orders").set("Authorization", as("cust-1")).set("Idempotency-Key", randomUUID()).send({ quoteId: "nope" }).expect(400);
      // The client cannot smuggle amounts into the order request either.
      await http().post("/v1/orders").set("Authorization", as("cust-1")).set("Idempotency-Key", randomUUID()).send({ quoteId: q.id, total: 1 }).expect(400);
      expect(await ctx.prisma.order.count()).toBe(0);
    });

    it("rejects a stale quote when the price changed, and leaves everything untouched", async () => {
      const { item, coupon, q } = await setup({ value: 10 });
      await ctx.prisma.menuItem.update({ where: { id: item.id }, data: { priceMinor: 100, price: "1.00" } });
      const res = await order(q.id, as("cust-1")).expect(409);
      expect(res.body.code).toBe("quote_stale");
      expect(await ctx.prisma.order.count()).toBe(0);
      expect((await ctx.prisma.quote.findUniqueOrThrow({ where: { id: q.id } })).consumedAt).toBeNull();
      expect((await ctx.prisma.coupon.findUniqueOrThrow({ where: { id: coupon!.id } })).redeemedCount).toBe(0);
    });

    it("rejects a quote whose item became unavailable", async () => {
      const { item, q } = await setup();
      await ctx.prisma.menuItem.update({ where: { id: item.id }, data: { available: false } });
      expect((await order(q.id, as("cust-1")).expect(409)).body.code).toBe("quote_stale");
    });

    it("pickup orders get a placeholder address", async () => {
      await mkUser("cust-1");
      const item = await mkItem();
      const q = (await quote({ items: [{ menuItemId: item.id, quantity: 1 }], fulfilment: { type: "pickup" } }, as("cust-1")).expect(201)).body;
      expect((await order(q.id, as("cust-1")).expect(201)).body.deliveryAddress).toBe("Pickup");
    });
  });

  describe("coupon limits under concurrency", () => {
    it("50 parallel orders against a 10-use coupon succeed exactly 10 times", async () => {
      const item = await mkItem({ priceMinor: 1000 });
      const coupon = await mkCoupon({ value: 10, totalLimit: 10 });
      const ids = Array.from({ length: 50 }, (_, i) => `bulk-${i}`);
      await ctx.prisma.user.createMany({ data: ids.map((id) => ({ id, name: id, email: `${id}@example.test`, role: "customer" as const, passwordHash: "x" })) });
      // Everyone is quoted while the coupon is still available, so only the atomic redemption can stop the overshoot.
      const quotes = await Promise.all(
        ids.map(async (id) => ({ id, q: (await quote({ items: [{ menuItemId: item.id, quantity: 1 }], fulfilment: delivery, couponCode: coupon.code }, as(id)).expect(201)).body }))
      );
      expect(quotes.every(({ q }) => q.couponApplied)).toBe(true);

      const results = await Promise.all(quotes.map(({ id, q }) => order(q.id, as(id))));
      const created = results.filter((r) => r.status === 201);
      const refused = results.filter((r) => r.status === 409);
      expect(created).toHaveLength(10);
      expect(refused).toHaveLength(40);
      expect(refused.every((r) => r.body.code === "coupon_exhausted")).toBe(true);

      expect((await ctx.prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).redeemedCount).toBe(10);
      expect(await ctx.prisma.order.count()).toBe(10);
      expect(await ctx.prisma.redemption.count({ where: { couponId: coupon.id } })).toBe(10);
      // Losers rolled back completely, including the quote consumption: they can retry without the coupon.
      expect(await ctx.prisma.quote.count({ where: { consumedAt: { not: null } } })).toBe(10);
    }, 60_000);

    it("a per-user limit holds even when two quotes were issued before the first order", async () => {
      await mkUser("cust-1");
      const item = await mkItem();
      const coupon = await mkCoupon({ value: 10, perUserLimit: 1 });
      const body = { items: [{ menuItemId: item.id, quantity: 1 }], fulfilment: delivery, couponCode: coupon.code };
      const [a, b] = await Promise.all([quote(body, as("cust-1")), quote(body, as("cust-1"))]);
      expect(a.body.couponApplied && b.body.couponApplied).toBe(true);
      const results = await Promise.all([order(a.body.id, as("cust-1")), order(b.body.id, as("cust-1"))]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(results.find((r) => r.status === 409)!.body.code).toBe("coupon_user_limit");
      // A fresh quote no longer applies the coupon.
      expect((await quote(body, as("cust-1")).expect(201)).body.couponApplied).toBe(false);
    });
  });

  describe("legacy POST /orders pricing authority", () => {
    let legacy: TestApp;
    const legacyHttp = () => request(legacy.app.getHttpServer());
    const body = (customerId: string, items: Array<{ name: string; quantity: number; price: number }>) => ({ customerId, deliveryAddress: "1 Main", items });

    const boot = async (mode: string) => {
      process.env.PRICING_AUTHORITY = mode;
      legacy = await createTestApp();
    };
    afterEach(async () => {
      delete process.env.PRICING_AUTHORITY;
      if (legacy) await legacy.app.close();
    });

    it("shadow (default): the client still decides, differences are logged", async () => {
      await boot("shadow");
      await legacy.prisma.user.create({ data: { id: "cust-1", name: "c", email: "c@example.test", role: "customer", passwordHash: "x" } });
      await legacy.prisma.menuItem.create({ data: { name: "Burger", description: "d", price: "10.00", priceMinor: 1000, category: "c", image: "i", prepTime: 1, tags: [] } });
      const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      try {
        const res = await legacyHttp().post("/orders").send(body("cust-1", [{ name: "Burger", quantity: 1, price: 0.01 }, { name: "Ghost", quantity: 1, price: 5 }])).expect(201);
        expect(res.body.totalMinor).toBe(501); // client prices honoured in shadow mode
        const messages = warn.mock.calls.map((c) => String(c[0]));
        expect(messages.some((m) => m.includes("order.pricing_shadow_diff") && m.includes("serverUnitMinor") && m.includes("unresolved"))).toBe(true);
      } finally {
        warn.mockRestore();
      }
    });

    it("enforce: catalogue prices win, unknown or ambiguous names are rejected, the fee applies", async () => {
      await boot("enforce");
      await legacy.prisma.user.create({ data: { id: "cust-1", name: "c", email: "c@example.test", role: "customer", passwordHash: "x" } });
      await legacy.prisma.setting.create({ data: { key: "checkout", valueJson: { deliveryFeeMinor: 200 } } });
      const burger = await legacy.prisma.menuItem.create({ data: { name: "Burger", description: "d", price: "10.00", priceMinor: 1000, category: "c", image: "i", prepTime: 1, tags: [] } });
      for (const dup of [1, 2]) {
        await legacy.prisma.menuItem.create({ data: { name: "Twin", description: `d${dup}`, price: "3.00", priceMinor: 300, category: "c", image: "i", prepTime: 1, tags: [] } });
      }

      const ok = await legacyHttp().post("/orders").send(body("cust-1", [{ name: "Burger", quantity: 2, price: 0.01 }])).expect(201);
      expect(ok.body).toMatchObject({ subtotalMinor: 2000, deliveryFeeMinor: 200, totalMinor: 2200, pricingVersion: 1 });
      expect(ok.body.items[0]).toMatchObject({ menuItemId: burger.id, unitPriceMinor: 1000, lineTotalMinor: 2000 });

      const ghost = await legacyHttp().post("/orders").send(body("cust-1", [{ name: "Ghost", quantity: 1, price: 1 }])).expect(422);
      expect(ghost.body).toMatchObject({ code: "items_unresolved", unresolved: ["Ghost"] });
      await legacyHttp().post("/orders").send(body("cust-1", [{ name: "Twin", quantity: 1, price: 1 }])).expect(422);
      expect(await legacy.prisma.order.count()).toBe(1);
    });

    it("legacy: original behaviour, client prices honoured and nothing logged", async () => {
      await boot("legacy");
      await legacy.prisma.user.create({ data: { id: "cust-1", name: "c", email: "c@example.test", role: "customer", passwordHash: "x" } });
      const res = await legacyHttp().post("/orders").send(body("cust-1", [{ name: "Whatever", quantity: 2, price: 1.5 }])).expect(201);
      expect(res.body).toMatchObject({ totalMinor: 300, pricingVersion: null });
    });
  });

  describe("admin price preview", () => {
    it("is typed and read-only", async () => {
      const preview = (payload: Record<string, unknown>) => http().post("/pricing/preview").set("Authorization", bearer("admin")).send(payload);
      const base = { subtotal: 40, deliveryFee: 5, itemCount: 2 };
      await preview(base).expect(201);
      await preview({ ...base, subtotal: -1 }).expect(400);
      await preview({ ...base, subtotal: "forty" }).expect(400);
      // orderId used to make a "preview" write redemption rows; it is no longer accepted.
      await preview({ ...base, orderId: "o1" }).expect(400);
      expect(await ctx.prisma.redemption.count()).toBe(0);
      await http().post("/pricing/preview").set("Authorization", bearer("customer")).send(base).expect(403);
    });
  });
});
