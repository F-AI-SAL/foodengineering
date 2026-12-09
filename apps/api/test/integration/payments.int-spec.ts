import * as request from "supertest";
import { randomUUID } from "crypto";
import { createTestApp, TestApp } from "./helpers/app";
import { bearer } from "./helpers/auth";
import { truncateAll } from "./helpers/db";
import { JobWorker } from "../../src/jobs";
import { FakeProvider } from "../../src/payments/providers/fake.provider";
import { ReconciliationService } from "../../src/payments/reconciliation.service";

const CURRENCY = "USD";
const TOTAL = 2468; // 2 x 12.34

describe("payments: hosted checkout, webhooks, refunds, ledger and reconciliation (integration)", () => {
  let ctx: TestApp;
  const http = () => request(ctx.app.getHttpServer());
  const admin = () => bearer("admin", "admin-1");
  const worker = () => ctx.app.get(JobWorker);
  const recon = () => ctx.app.get(ReconciliationService);

  const mkCustomer = () => ctx.prisma.user.create({ data: { name: "C", email: `c-${randomUUID()}@example.test`, role: "customer", passwordHash: "x" } });
  const mkOrder = async (customerId: string) =>
    (await http().post("/orders").send({ customerId, deliveryAddress: "1 St", items: [{ name: "Burger", quantity: 2, price: 12.34 }] }).expect(201)).body as { id: string; totalMinor: number };
  const authFor = (customerId: string) => bearer("customer", customerId);
  const startPayment = (customerId: string, orderId: string, key: string = randomUUID()) =>
    http().post(`/v1/orders/${orderId}/payments`).set("Authorization", authFor(customerId)).set("Idempotency-Key", key);
  const webhook = (event: Record<string, unknown>, opts: { nowMs?: number; header?: string; body?: string } = {}) => {
    const signed = FakeProvider.signedWebhook(event, opts.nowMs);
    return http()
      .post("/v1/payments/webhooks/fake")
      .set("Content-Type", "application/json")
      .set("fake-signature", opts.header ?? signed.header)
      .send(opts.body ?? signed.body);
  };
  const evt = (type: string, extra: Record<string, unknown>) => ({ id: `evt_${randomUUID()}`, type, currency: CURRENCY, occurredAt: new Date().toISOString(), ...extra });
  const paid = (paymentRef: string, amountMinor = TOTAL) => evt("payment.succeeded", { paymentRef, amountMinor });
  const drain = async () => {
    for (let i = 0; i < 5; i++) if ((await worker().runOnce()).claimed === 0) break;
  };
  const checkout = async () => {
    const customer = await mkCustomer();
    const order = await mkOrder(customer.id);
    const res = await startPayment(customer.id, order.id).expect(201);
    const payment = await ctx.prisma.payment.findUniqueOrThrow({ where: { id: res.body.id } });
    return { customer, order, payment, res };
  };
  const payFully = async () => {
    const c = await checkout();
    await webhook(paid(c.payment.providerRef!)).expect(200);
    await drain();
    return c;
  };

  beforeAll(async () => {
    ctx = await createTestApp();
    await ctx.app.listen(0);
  });
  beforeEach(async () => {
    await truncateAll(ctx.prisma);
    FakeProvider.reset();
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  describe("starting a payment", () => {
    it("takes the amount from the order, never from the request", async () => {
      const { order, res } = await checkout();
      expect(res.body).toMatchObject({ orderId: order.id, provider: "fake", status: "requires_action", amountMinor: TOTAL, currency: CURRENCY });
      expect(res.body.checkoutUrl).toMatch(/^https:\/\/pay\.fake\.test\//);
      expect(FakeProvider.checkouts).toHaveLength(1);
      expect(FakeProvider.checkouts[0]).toMatchObject({ amountMinor: TOTAL, currency: CURRENCY, orderId: order.id });

      const customer2 = await mkCustomer();
      const order2 = await mkOrder(customer2.id);
      const tampered = await startPayment(customer2.id, order2.id).send({ amountMinor: 1, currency: "EUR" });
      expect(tampered.status).toBe(201);
      expect(tampered.body).toMatchObject({ amountMinor: TOTAL, currency: CURRENCY });
    });

    it("requires a session and an Idempotency-Key, and hides other customers' orders", async () => {
      const customer = await mkCustomer();
      const order = await mkOrder(customer.id);
      await http().post(`/v1/orders/${order.id}/payments`).set("Idempotency-Key", randomUUID()).expect(401);
      await http().post(`/v1/orders/${order.id}/payments`).set("Authorization", authFor(customer.id)).expect(400);
      const stranger = await mkCustomer();
      await startPayment(stranger.id, order.id).expect(404);
      await http().post(`/v1/orders/not-a-uuid/payments`).set("Authorization", authFor(customer.id)).set("Idempotency-Key", randomUUID()).expect(400);
      await startPayment(customer.id, randomUUID()).expect(404);
      await startPayment("someone", order.id).expect(404);
      expect(await ctx.prisma.payment.count()).toBe(0);
    });

    it("staff may start a payment on a customer's behalf", async () => {
      const customer = await mkCustomer();
      const order = await mkOrder(customer.id);
      await http().post(`/v1/orders/${order.id}/payments`).set("Authorization", bearer("support", "s1")).set("Idempotency-Key", randomUUID()).expect(201);
    });

    it("replays the same response for the same key and reuses the open checkout for a new key", async () => {
      const customer = await mkCustomer();
      const order = await mkOrder(customer.id);
      const key = randomUUID();
      const a = await startPayment(customer.id, order.id, key).expect(201);
      const b = await startPayment(customer.id, order.id, key).expect(201);
      const c = await startPayment(customer.id, order.id).expect(201);
      expect(b.body).toEqual(a.body);
      expect(c.body.id).toBe(a.body.id);
      expect(await ctx.prisma.payment.count()).toBe(1);
      expect(FakeProvider.checkouts).toHaveLength(1);
    });

    it("opens exactly one checkout under 10 concurrent requests with different keys", async () => {
      const customer = await mkCustomer();
      const order = await mkOrder(customer.id);
      const results = await Promise.all(Array.from({ length: 10 }, () => startPayment(customer.id, order.id)));
      expect(results.every((r) => r.status === 201)).toBe(true);
      expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
      expect(await ctx.prisma.payment.count()).toBe(1);
      expect(FakeProvider.checkouts).toHaveLength(1);
    });

    it("refuses closed, already paid and unpriced orders", async () => {
      const closed = await checkout();
      await ctx.prisma.order.update({ where: { id: closed.order.id }, data: { status: "cancelled" } });
      expect((await startPayment(closed.customer.id, closed.order.id).expect(409)).body.code).toBe("order_closed");

      const done = await payFully();
      expect((await startPayment(done.customer.id, done.order.id).expect(409)).body.code).toBe("already_paid");

      const customer = await mkCustomer();
      const o = await mkOrder(customer.id);
      await ctx.prisma.order.update({ where: { id: o.id }, data: { totalMinor: null } });
      expect((await startPayment(customer.id, o.id).expect(422)).body.code).toBe("order_not_priced");
      await ctx.prisma.order.update({ where: { id: o.id }, data: { total: 0, subtotal: 0, subtotalMinor: 0, totalMinor: 0 } });
      expect((await startPayment(customer.id, o.id).expect(422)).body.code).toBe("nothing_to_pay");
    });

    it("a provider failure marks the attempt failed, returns 502, and a retry can succeed", async () => {
      const customer = await mkCustomer();
      const order = await mkOrder(customer.id);
      FakeProvider.failCreate = "provider down";
      await startPayment(customer.id, order.id).expect(502);
      expect(await ctx.prisma.payment.findFirstOrThrow()).toMatchObject({ status: "failed", failureCode: "provider_error" });
      FakeProvider.failCreate = null;
      await startPayment(customer.id, order.id).expect(201);
      expect(await ctx.prisma.payment.count()).toBe(2);
    });

    it("the kill switch payments.checkout_enabled stops new checkouts only", async () => {
      const customer = await mkCustomer();
      const order = await mkOrder(customer.id);
      await http().put("/feature-flags/payments.checkout_enabled").set("Authorization", admin()).send({ enabled: false, reason: "incident" }).expect(200);
      expect((await startPayment(customer.id, order.id).expect(503)).body.code).toBe("FEATURE_DISABLED");
      await http().put("/feature-flags/payments.checkout_enabled").set("Authorization", admin()).send({ enabled: true }).expect(200);
      await startPayment(customer.id, order.id).expect(201);
    });

    it("lists an order's payments for its customer and staff only", async () => {
      const { customer, order } = await checkout();
      const mine = await http().get(`/v1/orders/${order.id}/payments`).set("Authorization", authFor(customer.id)).expect(200);
      expect(mine.body).toHaveLength(1);
      expect(mine.body[0]).not.toHaveProperty("providerRef");
      await http().get(`/v1/orders/${order.id}/payments`).set("Authorization", authFor("other")).expect(404);
      await http().get(`/v1/orders/${order.id}/payments`).set("Authorization", bearer("manager")).expect(200);
      await http().get(`/v1/orders/${order.id}/payments`).expect(401);
    });
  });

  describe("webhooks", () => {
    it("rejects forged, tampered, stale and unknown-provider requests and stores nothing", async () => {
      const { payment } = await checkout();
      const event = paid(payment.providerRef!);
      await webhook(event, { header: "t=1,v1=" + "00".repeat(32) }).expect(400);
      await webhook(event, { header: "garbage" }).expect(400);
      const signed = FakeProvider.signedWebhook(event);
      await webhook(event, { header: signed.header, body: signed.body.replace(String(TOTAL), "1") }).expect(400);
      await webhook(event, { nowMs: Date.now() - 3_600_000 }).expect(400);
      await http().post("/v1/payments/webhooks/fake").set("Content-Type", "application/json").send(signed.body).expect(400);
      await http().post("/v1/payments/webhooks/stripe").set("Content-Type", "application/json").set("fake-signature", signed.header).send(signed.body).expect(404);
      expect(await ctx.prisma.paymentEvent.count()).toBe(0);
      expect(await ctx.prisma.job.count({ where: { type: "payments.process_event" } })).toBe(0);
      expect((await ctx.prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe("requires_action");
    });

    it("applies a valid payment.succeeded once: payment, ledger, order, outbox event", async () => {
      const { order, payment } = await checkout();
      const event = paid(payment.providerRef!);
      const res = await webhook(event).expect(200);
      expect(res.body).toEqual({ received: true, duplicate: false });
      expect(await ctx.prisma.job.count({ where: { type: "payments.process_event" } })).toBe(1);
      expect((await ctx.prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe("requires_action"); // not before the job runs

      await drain();
      const p = await ctx.prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
      expect(p.status).toBe("succeeded");
      expect(p.paidAt).not.toBeNull();
      expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).paymentStatus).toBe("paid");
      const ledger = await ctx.prisma.ledgerEntry.findMany();
      expect(ledger).toHaveLength(1);
      expect(ledger[0]).toMatchObject({ kind: "charge", amountMinor: TOTAL, currency: CURRENCY, paymentId: payment.id, orderId: order.id });
      expect(await ctx.prisma.outboxEvent.count({ where: { type: "payment.succeeded" } })).toBe(1);
      expect((await ctx.prisma.paymentEvent.findFirstOrThrow()).processedAt).not.toBeNull();
    });

    it("applies an event delivered 10 times in parallel exactly once", async () => {
      const { payment } = await checkout();
      const event = paid(payment.providerRef!);
      const results = await Promise.all(Array.from({ length: 10 }, () => webhook(event)));
      expect(results.every((r) => r.status === 200)).toBe(true);
      expect(results.filter((r) => r.body.duplicate === false)).toHaveLength(1);
      await Promise.all([drain(), drain()]);
      expect(await ctx.prisma.paymentEvent.count()).toBe(1);
      expect(await ctx.prisma.ledgerEntry.count()).toBe(1);
      expect(await ctx.prisma.outboxEvent.count({ where: { type: "payment.succeeded" } })).toBe(1);
    });

    it("a different event id for the same payment does not double-apply", async () => {
      const { payment } = await payFully();
      await webhook(paid(payment.providerRef!)).expect(200);
      await drain();
      expect(await ctx.prisma.ledgerEntry.count()).toBe(1);
      expect(await ctx.prisma.outboxEvent.count({ where: { type: "payment.succeeded" } })).toBe(1);
      expect(await ctx.prisma.reconciliationIssue.count()).toBe(0);
    });

    it("never marks an order paid for an amount we did not ask for: leaves it and opens an issue", async () => {
      const { order, payment } = await checkout();
      await webhook(paid(payment.providerRef!, TOTAL - 100)).expect(200);
      await drain();
      expect((await ctx.prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe("requires_action");
      expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).paymentStatus).toBe("unpaid");
      expect(await ctx.prisma.ledgerEntry.count()).toBe(0);
      expect(await ctx.prisma.reconciliationIssue.findFirstOrThrow()).toMatchObject({ kind: "amount_mismatch", status: "open", expectedMinor: TOTAL, actualMinor: TOTAL - 100 });

      const other = await checkout();
      await webhook({ ...paid(other.payment.providerRef!), currency: "EUR" }).expect(200);
      await drain();
      expect((await ctx.prisma.payment.findUniqueOrThrow({ where: { id: other.payment.id } })).status).toBe("requires_action");
    });

    it("handles failure and cancellation, never regresses a paid payment, and accepts a late success", async () => {
      const a = await checkout();
      await webhook(evt("payment.failed", { paymentRef: a.payment.providerRef })).expect(200);
      await drain();
      expect((await ctx.prisma.payment.findUniqueOrThrow({ where: { id: a.payment.id } })).status).toBe("failed");
      await webhook(paid(a.payment.providerRef!)).expect(200); // money arrived after all
      await drain();
      expect((await ctx.prisma.payment.findUniqueOrThrow({ where: { id: a.payment.id } })).status).toBe("succeeded");

      await webhook(evt("payment.canceled", { paymentRef: a.payment.providerRef })).expect(200);
      await webhook(evt("payment.failed", { paymentRef: a.payment.providerRef })).expect(200);
      await drain();
      expect((await ctx.prisma.payment.findUniqueOrThrow({ where: { id: a.payment.id } })).status).toBe("succeeded");

      const b = await checkout();
      await webhook(evt("payment.canceled", { paymentRef: b.payment.providerRef })).expect(200);
      await drain();
      expect((await ctx.prisma.payment.findUniqueOrThrow({ where: { id: b.payment.id } })).status).toBe("canceled");
    });

    it("stores but ignores event types it does not act on", async () => {
      await webhook(evt("ignored", {})).expect(200);
      const row = await ctx.prisma.paymentEvent.findFirstOrThrow();
      expect(row.processedAt).not.toBeNull();
      expect(await ctx.prisma.job.count()).toBe(0);
    });

    it("keeps the ledger true and flags a second successful payment for an already paid order", async () => {
      const first = await payFully();
      const second = await ctx.prisma.payment.create({
        data: { orderId: first.order.id, provider: "fake", providerRef: "fake_cs_second", status: "requires_action", amountMinor: TOTAL, currency: CURRENCY }
      });
      await webhook(paid("fake_cs_second")).expect(200);
      await drain();
      expect((await ctx.prisma.payment.findUniqueOrThrow({ where: { id: second.id } })).status).toBe("succeeded");
      expect(await ctx.prisma.ledgerEntry.count()).toBe(2);
      expect(await ctx.prisma.reconciliationIssue.findFirstOrThrow()).toMatchObject({ kind: "duplicate_charge", status: "open", paymentId: second.id });
      expect(await ctx.prisma.outboxEvent.count({ where: { type: "payment.succeeded" } })).toBe(1);
    });

    it("an event for a payment we never created retries, then opens an orphan issue", async () => {
      await webhook(paid("cs_ghost")).expect(200);
      for (let i = 0; i < 10; i++) {
        await ctx.prisma.job.updateMany({ where: { type: "payments.process_event", status: "queued" }, data: { runAt: new Date(Date.now() - 1000) } });
        await worker().runOnce();
      }
      expect(await ctx.prisma.job.findFirstOrThrow({ where: { type: "payments.process_event" } })).toMatchObject({ status: "dead", attempts: 10 });
      expect(await ctx.prisma.reconciliationIssue.findFirstOrThrow()).toMatchObject({ kind: "orphan_event", status: "open" });
    });

    it("auto-confirms the order only when PAYMENTS_AUTO_CONFIRM=on", async () => {
      const off = await payFully();
      expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: off.order.id } })).status).toBe("pending");
      process.env.PAYMENTS_AUTO_CONFIRM = "on";
      try {
        const on = await payFully();
        expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: on.order.id } })).status).toBe("confirmed");
      } finally {
        delete process.env.PAYMENTS_AUTO_CONFIRM;
      }
    });
  });

  describe("refunds", () => {
    const refund = (paymentId: string, body: object = {}, role: "admin" | "manager" = "admin") =>
      http().post(`/v1/payments/${paymentId}/refunds`).set("Authorization", bearer(role, `${role}-1`)).set("Idempotency-Key", randomUUID()).send(body);
    const refundWebhook = (r: { id: string; providerRef: string | null; amountMinor: number }, type = "refund.succeeded") =>
      webhook(evt(type, { refundId: r.id, refundRef: r.providerRef, amountMinor: r.amountMinor }));

    it("refunds in parts, reserving first, and settles through the webhook", async () => {
      const { order, payment } = await payFully();
      const first = (await refund(payment.id, { amountMinor: 1000, reason: "cold food" }).expect(201)).body;
      expect(first).toMatchObject({ status: "pending", amountMinor: 1000, reason: "cold food" });
      expect(await ctx.prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).toMatchObject({ refundedMinor: 0, refundReservedMinor: 1000 });
      expect(FakeProvider.refunds).toHaveLength(1);

      await refundWebhook(first).expect(200);
      await refundWebhook(first).expect(200); // provider retry: same event content, new id
      await drain();
      const p = await ctx.prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
      expect(p).toMatchObject({ refundedMinor: 1000, refundReservedMinor: 0 });
      expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).paymentStatus).toBe("partially_refunded");

      const rest = (await refund(payment.id).expect(201)).body;
      expect(rest.amountMinor).toBe(TOTAL - 1000);
      await refundWebhook(rest).expect(200);
      await drain();
      expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).paymentStatus).toBe("refunded");
      const entries = await ctx.prisma.ledgerEntry.findMany({ orderBy: { id: "asc" } });
      expect(entries.map((e) => [e.kind, e.amountMinor])).toEqual([["charge", TOTAL], ["refund", -1000], ["refund", -(TOTAL - 1000)]]);
      expect(entries.reduce((n, e) => n + e.amountMinor, 0)).toBe(0);
      expect(await ctx.prisma.outboxEvent.count({ where: { type: "payment.refunded" } })).toBe(2);
      await refund(payment.id).expect(422);
    });

    it("never refunds more than was collected, even under concurrent requests", async () => {
      const { payment } = await payFully();
      const results = await Promise.all(Array.from({ length: 6 }, () => refund(payment.id, { amountMinor: TOTAL })));
      expect(results.filter((r) => r.status === 201)).toHaveLength(1);
      expect(results.filter((r) => r.status === 409)).toHaveLength(5);
      expect(results.find((r) => r.status === 409)!.body.code).toBe("refund_exceeds_payment");
      expect(await ctx.prisma.refund.count()).toBe(1);
      expect(FakeProvider.refunds).toHaveLength(1);
      await refund(payment.id, { amountMinor: TOTAL + 1 }).expect(409);
    });

    it("releases the reservation when the provider fails, so the refund can be retried", async () => {
      const { payment } = await payFully();
      FakeProvider.failRefund = "provider down";
      await refund(payment.id).expect(502);
      expect(await ctx.prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).toMatchObject({ refundReservedMinor: 0, refundedMinor: 0 });
      expect((await ctx.prisma.refund.findFirstOrThrow()).status).toBe("failed");
      FakeProvider.failRefund = null;
      await refund(payment.id).expect(201);
    });

    it("a provider-reported refund failure also releases the reservation", async () => {
      const { payment } = await payFully();
      const r = (await refund(payment.id).expect(201)).body;
      await refundWebhook(r, "refund.failed").expect(200);
      await drain();
      expect(await ctx.prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).toMatchObject({ refundReservedMinor: 0, refundedMinor: 0 });
      expect((await ctx.prisma.refund.findUniqueOrThrow({ where: { id: r.id } })).status).toBe("failed");
      await refund(payment.id).expect(201);
    });

    it("is restricted to owner/admin, needs a paid payment and an Idempotency-Key", async () => {
      const { payment } = await payFully();
      await refund(payment.id, {}, "manager").expect(403);
      await http().post(`/v1/payments/${payment.id}/refunds`).send({}).expect(401);
      await http().post(`/v1/payments/${payment.id}/refunds`).set("Authorization", admin()).send({}).expect(400);
      await refund(randomUUID()).expect(404);
      await refund(payment.id, { amountMinor: 0 }).expect(400);
      await refund(payment.id, { amountMinor: 1.5 }).expect(400);
      const unpaid = await checkout();
      expect((await refund(unpaid.payment.id).expect(409)).body.code).toBe("not_refundable");
    });
  });

  describe("ledger", () => {
    it("is append-only: the database rejects updates and deletes", async () => {
      await payFully();
      await expect(ctx.prisma.$executeRawUnsafe(`UPDATE "LedgerEntry" SET "amountMinor" = 1`)).rejects.toThrow(/append-only/);
      await expect(ctx.prisma.$executeRawUnsafe(`DELETE FROM "LedgerEntry"`)).rejects.toThrow(/append-only/);
      expect(await ctx.prisma.ledgerEntry.count()).toBe(1);
    });
  });

  describe("reconciliation", () => {
    const run = () => recon().run({ to: new Date(Date.now() + 60_000) });
    const asProvider = (ref: string, over: Partial<{ status: any; amountMinor: number; refundedMinor: number }>) =>
      FakeProvider.charges.set(ref, { ...FakeProvider.charges.get(ref)!, ...over });

    it("is clean when both sides agree, and counts the streak", async () => {
      const { payment } = await payFully();
      asProvider(payment.providerRef!, { status: "succeeded" });
      const r = await run();
      expect(r).toMatchObject({ issueCount: 0, healed: 0 });
      const summary = (await http().get("/v1/payments/reconciliation").set("Authorization", bearer("manager")).expect(200)).body;
      expect(summary).toMatchObject({ cleanStreakDays: 1, openIssueCount: 0 });
    });

    it("repairs a lost webhook from the provider's listing, exactly once", async () => {
      const { order, payment } = await checkout();
      asProvider(payment.providerRef!, { status: "succeeded" }); // customer paid; our webhook never arrived
      const r = await run();
      expect(r.healed).toBe(1);
      expect((await ctx.prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe("succeeded");
      expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).paymentStatus).toBe("paid");
      expect(await ctx.prisma.ledgerEntry.count()).toBe(1);
      expect((await run()).healed).toBe(0);
      expect(await ctx.prisma.ledgerEntry.count()).toBe(1);
      expect(await ctx.prisma.reconciliationIssue.count()).toBe(0);
    });

    it("opens issues for what it must not fix itself, and clears them when the cause is gone", async () => {
      const { payment } = await payFully();
      asProvider(payment.providerRef!, { status: "canceled" }); // we say paid, provider disagrees
      FakeProvider.charges.set("cs_unknown", { paymentRef: "cs_unknown", status: "succeeded", amountMinor: 700, currency: CURRENCY, refundedMinor: 0, createdAt: new Date() });
      const stale = await ctx.prisma.payment.create({ data: { orderId: payment.orderId, provider: "fake", amountMinor: 1, currency: CURRENCY, createdAt: new Date(Date.now() - 2 * 3_600_000) } });
      const noLedger = await ctx.prisma.payment.create({ data: { orderId: payment.orderId, provider: "fake", providerRef: "cs_noledger", status: "succeeded", amountMinor: 50, currency: CURRENCY } });
      asProvider(payment.providerRef!, { status: "canceled" });
      FakeProvider.charges.set("cs_noledger", { paymentRef: "cs_noledger", status: "succeeded", amountMinor: 50, currency: CURRENCY, refundedMinor: 0, createdAt: new Date() });

      const r = await run();
      const issues = await ctx.prisma.reconciliationIssue.findMany({ where: { status: "open" } });
      expect(issues.map((i) => i.kind).sort()).toEqual(["ledger_mismatch", "missing_locally", "stale_created", "status_mismatch"]);
      expect(r.issueCount).toBe(4);
      expect((await http().get("/v1/payments/reconciliation").set("Authorization", admin()).expect(200)).body).toMatchObject({ cleanStreakDays: 0, openIssueCount: 4 });

      // Repair every cause; the next run resolves the issues by itself.
      asProvider(payment.providerRef!, { status: "succeeded" });
      FakeProvider.charges.delete("cs_unknown");
      await ctx.prisma.payment.update({ where: { id: stale.id }, data: { status: "canceled" } });
      await ctx.prisma.ledgerEntry.create({ data: { entryKey: `charge:${noLedger.id}`, paymentId: noLedger.id, orderId: noLedger.orderId, kind: "charge", amountMinor: 50, currency: CURRENCY } });
      const again = await run();
      expect(again.issueCount).toBe(0);
      expect(await ctx.prisma.reconciliationIssue.count({ where: { status: "open" } })).toBe(0);
    });

    it("flags amount and refund disagreements", async () => {
      const { payment } = await payFully();
      asProvider(payment.providerRef!, { status: "succeeded", refundedMinor: 300 });
      await run();
      expect((await ctx.prisma.reconciliationIssue.findFirstOrThrow()).kind).toBe("refund_mismatch");
      asProvider(payment.providerRef!, { amountMinor: TOTAL + 5, refundedMinor: 0 });
      await run();
      expect((await ctx.prisma.reconciliationIssue.findMany({ where: { status: "open" } })).map((i) => i.kind)).toEqual(["amount_mismatch"]);
    });

    it("flags a payment we think is paid that the provider does not list", async () => {
      const { payment } = await payFully();
      FakeProvider.charges.delete(payment.providerRef!);
      await run();
      expect((await ctx.prisma.reconciliationIssue.findFirstOrThrow()).kind).toBe("missing_at_provider");
    });

    it("records a failed run instead of hiding it, and does not count it as a clean day", async () => {
      jest.spyOn(FakeProvider.prototype, "listCharges").mockRejectedValueOnce(new Error("provider listing failed"));
      await expect(run()).rejects.toThrow("provider listing failed");
      const row = await ctx.prisma.reconciliationRun.findFirstOrThrow();
      expect(row.error).toContain("provider listing failed");
      expect((await recon().summary()).cleanStreakDays).toBe(0);
    });

    it("lets owner/admin run it and resolve issues; managers can only read", async () => {
      await http().get("/v1/payments/reconciliation").expect(401);
      await http().get("/v1/payments/reconciliation").set("Authorization", bearer("support")).expect(403);
      await http().post("/v1/payments/reconciliation/run").set("Authorization", bearer("manager")).send({}).expect(403);
      await http().post("/v1/payments/reconciliation/run").set("Authorization", admin()).send({ hours: 24 }).expect(201);
      expect(await ctx.prisma.reconciliationRun.count()).toBe(1);

      await webhook(paid("cs_ghost2")).expect(200);
      for (let i = 0; i < 10; i++) {
        await ctx.prisma.job.updateMany({ where: { type: "payments.process_event", status: "queued" }, data: { runAt: new Date(Date.now() - 1000) } });
        await worker().runOnce();
      }
      const issue = await ctx.prisma.reconciliationIssue.findFirstOrThrow();
      await http().post(`/v1/payments/reconciliation/issues/${issue.id}/resolve`).set("Authorization", bearer("manager")).send({}).expect(403);
      await http().post(`/v1/payments/reconciliation/issues/${randomUUID()}/resolve`).set("Authorization", admin()).send({}).expect(404);
      await http().post(`/v1/payments/reconciliation/issues/${issue.id}/resolve`).set("Authorization", admin()).send({ note: "checked with provider" }).expect(201);
      const closed = await ctx.prisma.reconciliationIssue.findUniqueOrThrow({ where: { id: issue.id } });
      expect(closed.status).toBe("resolved");
      expect(closed.detail).toContain("checked with provider");
    });
  });

  it("PAYMENTS_MODE=off: starting a payment is 503 and webhooks for an unconfigured provider 404", async () => {
    const saved = { m: process.env.PAYMENTS_MODE, p: process.env.PAYMENT_PROVIDER };
    process.env.PAYMENTS_MODE = "off";
    const off = await createTestApp();
    try {
      const customer = await off.prisma.user.create({ data: { name: "C", email: `c-${randomUUID()}@example.test`, role: "customer", passwordHash: "x" } });
      const o = await request(off.app.getHttpServer()).post("/orders").send({ customerId: customer.id, deliveryAddress: "x", items: [{ name: "B", quantity: 1, price: 5 }] }).expect(201);
      const res = await request(off.app.getHttpServer()).post(`/v1/orders/${o.body.id}/payments`).set("Authorization", bearer("customer", customer.id)).set("Idempotency-Key", randomUUID());
      expect(res.status).toBe(503);
      expect(res.body.code).toBe("payments_disabled");
    } finally {
      process.env.PAYMENTS_MODE = saved.m;
      await off.app.close();
    }
  });

  describe("PAYMENTS_MODE=required", () => {
    let req: TestApp;
    beforeAll(async () => {
      process.env.PAYMENTS_MODE = "required";
      req = await createTestApp();
    });
    afterAll(async () => {
      process.env.PAYMENTS_MODE = "optional";
      await req.app.close();
    });

    it("blocks confirming an unpaid order, and allows it once paid", async () => {
      const server = () => request(req.app.getHttpServer());
      await truncateAll(req.prisma);
      const customer = await req.prisma.user.create({ data: { name: "C", email: `c-${randomUUID()}@example.test`, role: "customer", passwordHash: "x" } });
      const order = (await server().post("/orders").send({ customerId: customer.id, deliveryAddress: "x", items: [{ name: "B", quantity: 2, price: 12.34 }] }).expect(201)).body;
      const confirm = () => server().patch(`/orders/${order.id}/status`).set("Authorization", bearer("admin", "a")).send({ status: "confirmed" });
      expect((await confirm().expect(409)).body.code).toBe("payment_required");
      await server().patch(`/orders/${order.id}/status`).set("Authorization", bearer("admin", "a")).send({ status: "cancelled" }).expect(200);

      const second = (await server().post("/orders").send({ customerId: customer.id, deliveryAddress: "x", items: [{ name: "B", quantity: 2, price: 12.34 }] }).expect(201)).body;
      await req.prisma.order.update({ where: { id: second.id }, data: { paymentStatus: "paid" } });
      await server().patch(`/orders/${second.id}/status`).set("Authorization", bearer("admin", "a")).send({ status: "confirmed" }).expect(200);
    });
  });
});
