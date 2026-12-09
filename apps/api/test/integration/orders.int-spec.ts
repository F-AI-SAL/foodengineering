import * as request from "supertest";
import { randomUUID } from "crypto";
import { createTestApp, TestApp } from "./helpers/app";
import { bearer } from "./helpers/auth";
import { truncateAll } from "./helpers/db";
import { OrdersService } from "../../src/orders/orders.service";
import { hashRequest } from "../../src/idempotency/idempotency.service";

const mkCustomer = (ctx: TestApp) =>
  ctx.prisma.user.create({ data: { name: "C", email: `c-${randomUUID()}@example.test`, role: "customer", passwordHash: "x" } });

const orderBody = (customerId: string, extra: Record<string, unknown> = {}) => ({
  customerId,
  deliveryAddress: "1 Test Street",
  items: [
    { name: "Burger", quantity: 2, price: 9.99 },
    { name: "Fries", quantity: 1, price: 3.5 }
  ],
  ...extra
});

describe("orders: money, idempotency and the status state machine (integration)", () => {
  describe("enforce mode", () => {
    let ctx: TestApp;
    const http = () => request(ctx.app.getHttpServer());
    const admin = () => bearer("admin", "admin-1");

    beforeAll(async () => {
      process.env.ORDER_STATE_MODE = "enforce";
      ctx = await createTestApp();
      // One real listening socket: supertest otherwise opens a fresh ephemeral server per call, which resets under 20 parallel requests.
      await ctx.app.listen(0);
    });
    beforeEach(() => truncateAll(ctx.prisma));
    afterAll(async () => {
      delete process.env.ORDER_STATE_MODE;
      await ctx.app.close();
    });

    describe("creating orders", () => {
      it("stores decimal and minor-unit money together and logs the first event", async () => {
        const customer = await mkCustomer(ctx);
        const res = await http().post("/orders").send(orderBody(customer.id)).expect(201);
        const order = await ctx.prisma.order.findUniqueOrThrow({ where: { id: res.body.id }, include: { items: true } });
        expect(order.total.toString()).toBe("23.48");
        expect(order.totalMinor).toBe(2348);
        expect(order.subtotalMinor).toBe(2348);
        expect(order.deliveryFeeMinor).toBe(0);
        expect(order.discountTotalMinor).toBe(0);
        expect(order.currency).toBe("USD");
        expect(order.items.map((i) => [i.unitPriceMinor, i.lineTotalMinor]).sort()).toEqual([[350, 350], [999, 1998]]);
        const events = await ctx.prisma.orderEvent.findMany({ where: { orderId: order.id } });
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ fromStatus: null, toStatus: "pending", reason: "created" });
      });

      it("avoids float drift in the total", async () => {
        const customer = await mkCustomer(ctx);
        const body = orderBody(customer.id, { items: [{ name: "a", quantity: 1, price: 0.1 }, { name: "b", quantity: 1, price: 0.2 }] });
        const res = await http().post("/orders").send(body).expect(201);
        expect(String(res.body.total)).toBe("0.3");
        expect(res.body.totalMinor).toBe(30);
      });

      it("rejects invalid quantities and prices", async () => {
        const customer = await mkCustomer(ctx);
        for (const item of [
          { name: "x", quantity: 0, price: 1 },
          { name: "x", quantity: -2, price: 1 },
          { name: "x", quantity: 1.5, price: 1 },
          { name: "x", quantity: 1, price: -1 }
        ]) {
          await http().post("/orders").send(orderBody(customer.id, { items: [item] })).expect(400);
        }
        await http().post("/orders").send(orderBody(customer.id, { items: [] })).expect(400);
      });
    });

    describe("idempotency", () => {
      it("20 concurrent identical requests create exactly one order", async () => {
        const customer = await mkCustomer(ctx);
        const key = randomUUID();
        const body = orderBody(customer.id);
        const responses = await Promise.all(
          Array.from({ length: 20 }, () => http().post("/orders").set("Idempotency-Key", key).send(body))
        );
        expect(await ctx.prisma.order.count()).toBe(1);
        const created = responses.filter((r) => r.status === 201);
        expect(created.length).toBeGreaterThanOrEqual(1);
        expect(new Set(created.map((r) => r.body.id)).size).toBe(1);
        for (const r of responses.filter((x) => x.status !== 201)) {
          expect(r.status).toBe(409);
          expect(Number(r.headers["retry-after"])).toBeGreaterThanOrEqual(1);
        }
      });

      it("replays the stored response for a repeat", async () => {
        const customer = await mkCustomer(ctx);
        const key = randomUUID();
        const body = orderBody(customer.id);
        const first = await http().post("/orders").set("Idempotency-Key", key).send(body).expect(201);
        const second = await http().post("/orders").set("Idempotency-Key", key).send(body).expect(201);
        expect(second.body.id).toBe(first.body.id);
        expect(second.headers["idempotent-replayed"]).toBe("true");
        expect(first.headers["idempotent-replayed"]).toBeUndefined();
        expect(await ctx.prisma.order.count()).toBe(1);
      });

      it("treats key order in the body as the same request", async () => {
        const customer = await mkCustomer(ctx);
        const key = randomUUID();
        await http().post("/orders").set("Idempotency-Key", key).send(orderBody(customer.id)).expect(201);
        const reordered = { items: orderBody(customer.id).items, deliveryAddress: "1 Test Street", customerId: customer.id };
        await http().post("/orders").set("Idempotency-Key", key).send(reordered).expect(201);
        expect(await ctx.prisma.order.count()).toBe(1);
      });

      it("rejects key reuse with a different body (422)", async () => {
        const customer = await mkCustomer(ctx);
        const key = randomUUID();
        await http().post("/orders").set("Idempotency-Key", key).send(orderBody(customer.id)).expect(201);
        await http().post("/orders").set("Idempotency-Key", key).send(orderBody(customer.id, { deliveryAddress: "elsewhere" })).expect(422);
        expect(await ctx.prisma.order.count()).toBe(1);
      });

      it("rejects malformed keys", async () => {
        const customer = await mkCustomer(ctx);
        await http().post("/orders").set("Idempotency-Key", "short").send(orderBody(customer.id)).expect(400);
        await http().post("/orders").set("Idempotency-Key", "has spaces in it, not ok!").send(orderBody(customer.id)).expect(400);
      });

      it("works without a key (legacy clients)", async () => {
        const customer = await mkCustomer(ctx);
        await http().post("/orders").send(orderBody(customer.id)).expect(201);
        await http().post("/orders").send(orderBody(customer.id)).expect(201);
        expect(await ctx.prisma.order.count()).toBe(2);
      });

      it("releases the key when the request fails, so the client can retry", async () => {
        const customer = await mkCustomer(ctx);
        const key = randomUUID();
        await http().post("/orders").set("Idempotency-Key", key).send(orderBody(customer.id, { items: [] })).expect(400);
        await http().post("/orders").set("Idempotency-Key", key).send(orderBody(customer.id)).expect(201);
      });

      it("recovers after a crash once the lock has expired", async () => {
        const customer = await mkCustomer(ctx);
        const body = orderBody(customer.id);
        // Learn the scope this test client is assigned, then simulate a crashed first attempt under a fresh key.
        await http().post("/orders").set("Idempotency-Key", randomUUID()).send(body).expect(201);
        const { scope } = await ctx.prisma.idempotencyKey.findFirstOrThrow();
        await truncateAll(ctx.prisma);
        const customer2 = await mkCustomer(ctx);
        const body2 = orderBody(customer2.id);
        const key = randomUUID();
        await ctx.prisma.idempotencyKey.create({
          data: {
            scope,
            key,
            method: "POST",
            path: "/orders",
            requestHash: hashRequest("POST", "/orders", body2),
            lockedUntil: new Date(Date.now() - 1000),
            expiresAt: new Date(Date.now() + 60_000)
          }
        });
        await http().post("/orders").set("Idempotency-Key", key).send(body2).expect(201);
        expect(await ctx.prisma.order.count()).toBe(1);
        const row = await ctx.prisma.idempotencyKey.findUniqueOrThrow({ where: { scope_key: { scope, key } } });
        expect(row.completedAt).not.toBeNull();
        expect(row.status).toBe(201);
      });

      it("answers 409 with Retry-After while another attempt still holds the lock", async () => {
        const customer = await mkCustomer(ctx);
        const body = orderBody(customer.id);
        await http().post("/orders").set("Idempotency-Key", randomUUID()).send(body).expect(201);
        const { scope } = await ctx.prisma.idempotencyKey.findFirstOrThrow();
        const key = randomUUID();
        await ctx.prisma.idempotencyKey.create({
          data: {
            scope,
            key,
            method: "POST",
            path: "/orders",
            requestHash: hashRequest("POST", "/orders", body),
            lockedUntil: new Date(Date.now() + 20_000),
            expiresAt: new Date(Date.now() + 60_000)
          }
        });
        const res = await http().post("/orders").set("Idempotency-Key", key).send(body).expect(409);
        expect(Number(res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
        expect(await ctx.prisma.order.count()).toBe(1);
      });

      it("the unique (customer, key) constraint is a backstop when the interceptor is bypassed", async () => {
        const customer = await mkCustomer(ctx);
        const service = ctx.app.get(OrdersService);
        const dto = orderBody(customer.id) as never;
        const [a, b] = await Promise.all([service.create(dto, "backstop-key-0123456789"), service.create(dto, "backstop-key-0123456789")]);
        expect(a.id).toBe(b.id);
        expect(await ctx.prisma.order.count()).toBe(1);
      });
    });

    describe("status transitions", () => {
      const makeOrder = async () => {
        const customer = await mkCustomer(ctx);
        return (await http().post("/orders").send(orderBody(customer.id)).expect(201)).body.id as string;
      };
      const move = (id: string, status: string, reason?: string) =>
        http().patch(`/orders/${id}/status`).set("Authorization", admin()).send({ status, reason });

      it("walks the happy path and records every step with the actor", async () => {
        const id = await makeOrder();
        await move(id, "confirmed").expect(200);
        await move(id, "preparing").expect(200);
        await move(id, "ready").expect(200);
        await move(id, "on_delivery").expect(409); // no rider yet
        const rider = await ctx.prisma.user.create({ data: { name: "R", email: "r@example.test", role: "rider", passwordHash: "x" } });
        await http().patch(`/orders/${id}/assign`).set("Authorization", admin()).send({ riderId: rider.id }).expect(200);
        await move(id, "on_delivery").expect(200);
        const done = await move(id, "delivered", "handed over").expect(200);
        expect(done.body.status).toBe("delivered");

        const events = (await http().get(`/orders/${id}/events`).set("Authorization", admin()).expect(200)).body;
        expect(events.map((e: { toStatus: string }) => e.toStatus)).toEqual(["pending", "confirmed", "preparing", "ready", "on_delivery", "delivered"]);
        expect(events[1]).toMatchObject({ fromStatus: "pending", actorType: "user", actorId: "admin-1" });
        expect(events[5].reason).toBe("handed over");
        // Replay property: the last event reproduces the stored status.
        const order = await ctx.prisma.order.findUniqueOrThrow({ where: { id } });
        expect(events[events.length - 1].toStatus).toBe(order.status);
      });

      it("rejects illegal transitions with 409 and the allowed list, and changes nothing", async () => {
        const id = await makeOrder();
        const res = await move(id, "delivered").expect(409);
        expect(res.body.allowed).toEqual(["confirmed", "cancelled"]);
        expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id } })).status).toBe("pending");
        expect(await ctx.prisma.orderEvent.count({ where: { orderId: id } })).toBe(1);
      });

      it("treats terminal states as final", async () => {
        const id = await makeOrder();
        await move(id, "cancelled").expect(200);
        const res = await move(id, "confirmed").expect(409);
        expect(res.body.allowed).toEqual([]);
      });

      it("lets exactly one of two concurrent identical transitions win", async () => {
        const id = await makeOrder();
        const results = await Promise.all([move(id, "confirmed"), move(id, "confirmed")]);
        expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
        expect(await ctx.prisma.orderEvent.count({ where: { orderId: id, toStatus: "confirmed" } })).toBe(1);
      });

      it("404s for unknown orders and requires staff", async () => {
        await move(randomUUID(), "confirmed").expect(404);
        const id = await makeOrder();
        await http().patch(`/orders/${id}/status`).send({ status: "confirmed" }).expect(401);
        await http().patch(`/orders/${id}/status`).set("Authorization", bearer("customer")).send({ status: "confirmed" }).expect(403);
        await http().get(`/orders/${id}/events`).set("Authorization", bearer("customer")).expect(403);
      });
    });
  });

  describe("warn mode (default)", () => {
    let ctx: TestApp;
    const http = () => request(ctx.app.getHttpServer());
    beforeAll(async () => {
      delete process.env.ORDER_STATE_MODE;
      ctx = await createTestApp();
    });
    beforeEach(() => truncateAll(ctx.prisma));
    afterAll(() => ctx.app.close());

    it("allows an illegal transition but records that it was one", async () => {
      const customer = await mkCustomer(ctx);
      const id = (await http().post("/orders").send(orderBody(customer.id)).expect(201)).body.id;
      await http().patch(`/orders/${id}/status`).set("Authorization", bearer("admin")).send({ status: "delivered" }).expect(200);
      const events = await ctx.prisma.orderEvent.findMany({ where: { orderId: id }, orderBy: { id: "asc" } });
      expect(events[1].toStatus).toBe("delivered");
      expect(events[1].reason).toMatch(/^warn: /);
    });
  });
});
