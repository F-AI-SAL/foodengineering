import * as request from "supertest";
import { randomUUID } from "crypto";
import { ConfigService } from "@nestjs/config";
import { createTestApp, TestApp } from "./helpers/app";
import { bearer } from "./helpers/auth";
import { truncateAll } from "./helpers/db";
import { JobQueueService, JobRegistry, JobWorker, DeferJob, PermanentJobError } from "../../src/jobs";
import { OutboxRelay, OutboxService, OutboxSubscribers } from "../../src/outbox";
import { CommsService } from "../../src/comms";
import { MemoryTransport } from "../../src/comms/providers";

describe("outbox, job queue and in-process comms (integration)", () => {
  let ctx: TestApp;
  let queue: JobQueueService;
  let registry: JobRegistry;
  let worker: JobWorker;
  let relay: OutboxRelay;
  let outbox: OutboxService;
  let subscribers: OutboxSubscribers;
  let comms: CommsService;
  const http = () => request(ctx.app.getHttpServer());
  const admin = () => bearer("admin", "admin-1");

  const newWorker = () => new JobWorker(queue, registry, ctx.app.get(ConfigService));
  const unique = (p: string) => `${p}.${randomUUID().slice(0, 8)}`;
  const past = () => new Date(Date.now() - 60_000);
  const makeDue = (id: string) => ctx.prisma.job.update({ where: { id }, data: { runAt: past() } });
  const mkCustomer = (extra: Record<string, unknown> = {}) =>
    ctx.prisma.user.create({ data: { name: "Ana", email: `c-${randomUUID()}@example.test`, role: "customer", passwordHash: "x", ...extra } });
  const mkOrder = async (customerId: string) =>
    (await http().post("/orders").send({ customerId, deliveryAddress: "1 St", items: [{ name: "Burger", quantity: 1, price: 5 }] }).expect(201)).body;

  beforeAll(async () => {
    process.env.ORDER_STATE_MODE = "enforce";
    ctx = await createTestApp();
    await ctx.app.listen(0);
    queue = ctx.app.get(JobQueueService);
    registry = ctx.app.get(JobRegistry);
    worker = ctx.app.get(JobWorker);
    relay = ctx.app.get(OutboxRelay);
    outbox = ctx.app.get(OutboxService);
    subscribers = ctx.app.get(OutboxSubscribers);
    comms = ctx.app.get(CommsService);
  });
  beforeEach(async () => {
    await truncateAll(ctx.prisma);
    MemoryTransport.reset();
    delete process.env.COMMS_ORDER_NOTIFICATIONS;
  });
  afterAll(async () => {
    delete process.env.ORDER_STATE_MODE;
    await ctx.app.close();
  });

  describe("job queue", () => {
    it("enqueues inside the caller's transaction: rollback leaves nothing, commit leaves one job", async () => {
      await expect(
        ctx.prisma.$transaction(async (tx) => {
          await queue.enqueue(tx, { type: "t.rollback", payload: {} });
          throw new Error("boom");
        })
      ).rejects.toThrow("boom");
      expect(await ctx.prisma.job.count()).toBe(0);
      await ctx.prisma.$transaction((tx) => queue.enqueue(tx, { type: "t.commit", payload: { a: 1 } }));
      expect(await ctx.prisma.job.count()).toBe(1);
    });

    it("ignores a repeated dedupeKey", async () => {
      const a = await queue.enqueue(ctx.prisma, { type: "t", payload: {}, dedupeKey: "k1" });
      const b = await queue.enqueue(ctx.prisma, { type: "t", payload: {}, dedupeKey: "k1" });
      expect([a.created, b.created]).toEqual([true, false]);
      expect(await ctx.prisma.job.count()).toBe(1);
    });

    it("never hands the same job to two workers (30 jobs, 5 concurrent claimers)", async () => {
      for (let i = 0; i < 30; i++) await queue.enqueue(ctx.prisma, { type: "t", payload: { i } });
      const batches = await Promise.all(["w1", "w2", "w3", "w4", "w5"].map((w) => queue.claim(w, 10, 60_000)));
      const ids = batches.flat().map((j) => j.id);
      expect(ids).toHaveLength(30);
      expect(new Set(ids).size).toBe(30);
    });

    it("recovers a crashed worker's job after the lock expires, and not before", async () => {
      await queue.enqueue(ctx.prisma, { type: "t", payload: {} });
      const t0 = new Date();
      const first = await queue.claim("dead-worker", 1, 1000, t0);
      expect(first).toHaveLength(1);
      expect(await queue.claim("w2", 1, 1000, new Date(t0.getTime() + 500))).toHaveLength(0);
      const again = await queue.claim("w2", 1, 1000, new Date(t0.getTime() + 2000));
      expect(again).toHaveLength(1);
      expect(again[0]).toMatchObject({ id: first[0].id, attempts: 2 });
    });

    it("fences the outcome: a worker that lost its lock cannot overwrite the new owner", async () => {
      await queue.enqueue(ctx.prisma, { type: "t", payload: {} });
      const t0 = new Date();
      const [a] = await queue.claim("A", 1, 1000, t0);
      const [b] = await queue.claim("B", 1, 1000, new Date(t0.getTime() + 2000));
      expect(await queue.complete(a.id, "A", false)).toBe(false);
      expect(await queue.fail(a, "A", "late", new Date())).toBe("lost");
      expect(await queue.complete(b.id, "B", false)).toBe(true);
      expect((await ctx.prisma.job.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("succeeded");
    });

    it("buries a job that keeps killing its worker instead of looping forever", async () => {
      await queue.enqueue(ctx.prisma, { type: "t", payload: {}, maxAttempts: 2 });
      let now = new Date();
      for (let i = 0; i < 2; i++) {
        expect(await queue.claim("crashy", 1, 1000, now)).toHaveLength(1);
        now = new Date(now.getTime() + 5000);
      }
      expect(await queue.claim("w", 1, 1000, now)).toHaveLength(0);
      const job = await ctx.prisma.job.findFirstOrThrow();
      expect(job.status).toBe("dead");
      expect(job.lastError).toContain("lock expired");
    });

    it("retries with backoff, then goes dead after maxAttempts; retry-dead puts it back", async () => {
      const type = unique("t.fail");
      let calls = 0;
      registry.register(type, async () => {
        calls++;
        throw new Error("nope");
      });
      const { id } = await queue.enqueue(ctx.prisma, { type, payload: {}, maxAttempts: 3 });
      for (let i = 1; i <= 3; i++) {
        await makeDue(id);
        const r = await worker.runOnce();
        expect(r.claimed).toBe(1);
        const row = await ctx.prisma.job.findUniqueOrThrow({ where: { id } });
        expect(row.attempts).toBe(i);
        expect(row.status).toBe(i < 3 ? "queued" : "dead");
        if (i < 3) expect(row.runAt.getTime()).toBeGreaterThan(Date.now());
      }
      expect(calls).toBe(3);
      expect((await worker.runOnce()).claimed).toBe(0);
      expect(await queue.retryDead(type)).toBe(1);
      expect((await ctx.prisma.job.findUniqueOrThrow({ where: { id } })).status).toBe("queued");
    });

    it("defers without consuming an attempt, and a permanent error is dead at once", async () => {
      const deferType = unique("t.defer");
      const permType = unique("t.perm");
      registry.register(deferType, async () => {
        throw new DeferJob(60_000, "paused");
      });
      registry.register(permType, async () => {
        throw new PermanentJobError("bad payload");
      });
      const d = await queue.enqueue(ctx.prisma, { type: deferType, payload: {} });
      const p = await queue.enqueue(ctx.prisma, { type: permType, payload: {} });
      const r = await worker.runOnce();
      expect(r).toMatchObject({ claimed: 2, deferred: 1, dead: 1 });
      expect(await ctx.prisma.job.findUniqueOrThrow({ where: { id: d.id } })).toMatchObject({ status: "queued", attempts: 0 });
      expect(await ctx.prisma.job.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ status: "dead", attempts: 1 });
    });

    it("retries a job whose handler is not registered yet (deploy skew) instead of dropping it", async () => {
      const { id } = await queue.enqueue(ctx.prisma, { type: unique("t.unknown"), payload: {} });
      await worker.runOnce();
      const row = await ctx.prisma.job.findUniqueOrThrow({ where: { id } });
      expect(row.status).toBe("queued");
      expect(row.lastError).toContain("No handler");
    });
  });

  describe("transactional outbox", () => {
    it("records an event with the status change, and none when the change is rejected", async () => {
      const customer = await mkCustomer();
      const order = await mkOrder(customer.id);
      expect(await ctx.prisma.outboxEvent.count({ where: { type: "order.created" } })).toBe(1);

      await http().patch(`/orders/${order.id}/status`).set("Authorization", admin()).send({ status: "confirmed" }).expect(200);
      const changed = await ctx.prisma.outboxEvent.findMany({ where: { type: "order.status_changed" } });
      expect(changed).toHaveLength(1);
      expect(changed[0].payload).toMatchObject({ orderId: order.id, fromStatus: "pending", toStatus: "confirmed", customerId: customer.id });

      // pending is not reachable from confirmed in enforce mode: 409, and no event for the rejected change.
      await http().patch(`/orders/${order.id}/status`).set("Authorization", admin()).send({ status: "pending" }).expect(409);
      expect(await ctx.prisma.outboxEvent.count({ where: { type: "order.status_changed" } })).toBe(1);
    });

    it("dispatches each event once to its subscribers, even when run repeatedly", async () => {
      const type = unique("e.once");
      const seen: bigint[] = [];
      subscribers.subscribe(type, "probe", async (event, tx) => {
        seen.push(event.id);
        await queue.enqueue(tx, { type: "t", payload: {}, dedupeKey: `probe:${event.id}` });
      });
      await outbox.emit(ctx.prisma, { type, aggregateType: "x", aggregateId: "1", payload: {} });
      expect(await relay.runOnce()).toEqual({ dispatched: 1, failed: 0 });
      expect(await relay.runOnce()).toEqual({ dispatched: 0, failed: 0 });
      expect(seen).toHaveLength(1);
      expect(await ctx.prisma.job.count()).toBe(1);
      expect((await ctx.prisma.outboxEvent.findFirstOrThrow()).dispatchedAt).not.toBeNull();
    });

    it("crash between enqueue and 'dispatched' leaves no job, and the retry creates exactly one", async () => {
      const type = unique("e.crash");
      let crash = true;
      subscribers.subscribe(type, "probe", async (event, tx) => {
        await queue.enqueue(tx, { type: "t", payload: {}, dedupeKey: `crash:${event.id}` });
        if (crash) throw new Error("process died");
      });
      await outbox.emit(ctx.prisma, { type, aggregateType: "x", aggregateId: "1", payload: {} });
      expect(await relay.runOnce()).toEqual({ dispatched: 0, failed: 1 });
      expect(await ctx.prisma.job.count()).toBe(0);
      const ev = await ctx.prisma.outboxEvent.findFirstOrThrow();
      expect(ev).toMatchObject({ attempts: 1, dispatchedAt: null });
      expect(ev.lastError).toContain("process died");
      expect(ev.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());

      crash = false;
      expect((await relay.runOnce()).dispatched).toBe(0); // backoff not elapsed
      expect(await relay.runOnce(10, new Date(Date.now() + 3_600_000))).toEqual({ dispatched: 1, failed: 0 });
      expect(await ctx.prisma.job.count()).toBe(1);
    });

    it("the dedupe key alone makes a repeated subscriber run harmless", async () => {
      const type = unique("e.dedupe");
      subscribers.subscribe(type, "probe", async () => undefined);
      const key = `outbox:123:probe`;
      await queue.enqueue(ctx.prisma, { type: "t", payload: {}, dedupeKey: key });
      await queue.enqueue(ctx.prisma, { type: "t", payload: {}, dedupeKey: key });
      expect(await ctx.prisma.job.count()).toBe(1);
    });

    it("dispatches 40 events exactly once across 4 concurrent relays", async () => {
      const type = unique("e.many");
      const counts = new Map<string, number>();
      subscribers.subscribe(type, "probe", async (event) => {
        counts.set(String(event.id), (counts.get(String(event.id)) ?? 0) + 1);
      });
      for (let i = 0; i < 40; i++) await outbox.emit(ctx.prisma, { type, aggregateType: "x", aggregateId: String(i), payload: {} });
      await Promise.all([relay.runOnce(), relay.runOnce(), relay.runOnce(), relay.runOnce()]);
      await relay.runOnce();
      expect(counts.size).toBe(40);
      expect([...counts.values()].every((n) => n === 1)).toBe(true);
    });

    it("stops retrying after 10 attempts and reports the event as failed", async () => {
      const type = unique("e.poison");
      subscribers.subscribe(type, "probe", async () => {
        throw new Error("always");
      });
      await outbox.emit(ctx.prisma, { type, aggregateType: "x", aggregateId: "1", payload: {} });
      for (let i = 0; i < 12; i++) await relay.runOnce(10, new Date(Date.now() + (i + 1) * 3_600_000 * 24));
      const ev = await ctx.prisma.outboxEvent.findFirstOrThrow();
      expect(ev.attempts).toBe(10);
      expect(ev.dispatchedAt).toBeNull();
      expect((await queue.stats()).outboxFailed).toBe(1);
    });
  });

  describe("comms in process", () => {
    it("password reset: token and message commit together; the link is sent once and then scrubbed", async () => {
      const user = await ctx.prisma.user.create({ data: { name: "Admin", email: "admin@example.test", role: "admin", passwordHash: "x" } });
      await http().post("/auth/forgot-password").send({ email: user.email }).expect(201);
      expect(await ctx.prisma.passwordResetToken.count()).toBe(1);
      expect(await ctx.prisma.job.count({ where: { type: "comms.send" } })).toBe(1);

      expect((await worker.runOnce()).succeeded).toBe(1);
      expect((await worker.runOnce()).claimed).toBe(0);
      expect(MemoryTransport.sentEmail).toHaveLength(1);
      expect(MemoryTransport.sentEmail[0].to).toBe(user.email);
      expect(MemoryTransport.sentEmail[0].text).toMatch(/reset=[0-9a-f]{64}/);

      const job = await ctx.prisma.job.findFirstOrThrow();
      expect(job).toMatchObject({ status: "succeeded", payload: {} });
      const log = await ctx.prisma.messageLog.findFirstOrThrow();
      expect(log).toMatchObject({ status: "sent", channel: "email", provider: "memory", attempts: 1 });
      expect(JSON.stringify(log)).not.toMatch(/reset=/);
    });

    it("unknown email creates nothing and sends nothing", async () => {
      await http().post("/auth/forgot-password").send({ email: "nobody@example.test" }).expect(201);
      expect(await ctx.prisma.job.count()).toBe(0);
    });

    it("CRASH TEST: a worker dies after claiming; another sends the message exactly once", async () => {
      await comms.enqueue(ctx.prisma, { channel: "email", to: "a@example.test", subject: "S", text: "T" });
      const t0 = new Date();
      expect(await queue.claim("dead-worker", 1, 1000, t0)).toHaveLength(1);
      expect(MemoryTransport.sentEmail).toHaveLength(0);

      expect((await worker.runOnce(t0)).claimed).toBe(0); // lock still held
      expect((await worker.runOnce(new Date(t0.getTime() + 5000))).succeeded).toBe(1);
      expect((await worker.runOnce(new Date(t0.getTime() + 10_000))).claimed).toBe(0);
      expect(MemoryTransport.sentEmail).toHaveLength(1);
    });

    it("CRASH TEST: completion lost after a successful send does not send again", async () => {
      await comms.enqueue(ctx.prisma, { channel: "email", to: "b@example.test", subject: "S", text: "T" });
      const t0 = new Date();
      const [job] = await queue.claim("dying", 1, 1000, t0);
      await comms.deliver(job); // sent and logged, then the process dies before queue.complete
      expect(MemoryTransport.sentEmail).toHaveLength(1);

      const r = await worker.runOnce(new Date(t0.getTime() + 5000));
      expect(r.succeeded).toBe(1);
      expect(MemoryTransport.sentEmail).toHaveLength(1);
      expect((await ctx.prisma.job.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("succeeded");
    });

    it("CRASH TEST: 25 messages, 5 concurrent workers, no duplicates and no losses", async () => {
      for (let i = 0; i < 25; i++) await comms.enqueue(ctx.prisma, { channel: "email", to: `u${i}@example.test`, subject: "S", text: String(i) });
      const workers = Array.from({ length: 5 }, newWorker);
      for (let round = 0; round < 3; round++) await Promise.all(workers.map((w) => w.runOnce()));
      const recipients = MemoryTransport.sentEmail.map((m) => m.to);
      expect(recipients).toHaveLength(25);
      expect(new Set(recipients).size).toBe(25);
      expect(await ctx.prisma.job.count({ where: { status: "succeeded" } })).toBe(25);
    });

    it("a provider outage retries later and sends once when it recovers", async () => {
      const { id } = await comms.enqueue(ctx.prisma, { channel: "whatsapp", to: "+15550001", body: "hi" });
      MemoryTransport.failWith = "provider down";
      await worker.runOnce();
      expect(await ctx.prisma.job.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "queued", attempts: 1, lastError: "provider down" });
      expect(await ctx.prisma.messageLog.findFirstOrThrow()).toMatchObject({ status: "failed", error: "provider down" });

      MemoryTransport.failWith = null;
      await makeDue(id);
      await worker.runOnce();
      expect(MemoryTransport.sentWhatsapp).toEqual([{ to: "+15550001", body: "hi" }]);
      expect(await ctx.prisma.messageLog.findFirstOrThrow()).toMatchObject({ status: "sent", attempts: 2, error: null });
    });

    it("kill switch comms.sending_enabled holds messages and releases them when turned back on", async () => {
      const { id } = await comms.enqueue(ctx.prisma, { channel: "email", to: "k@example.test", subject: "S", text: "T" });
      const put = (enabled: boolean) =>
        http().put("/feature-flags/comms.sending_enabled").set("Authorization", admin()).send({ enabled, reason: "test" }).expect(200);
      await put(false);
      await worker.runOnce();
      expect(MemoryTransport.sentEmail).toHaveLength(0);
      expect(await ctx.prisma.job.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "queued", attempts: 0 });

      await put(true);
      await makeDue(id);
      await worker.runOnce();
      expect(MemoryTransport.sentEmail).toHaveLength(1);
    });

    it("invalid payloads go straight to dead instead of retrying", async () => {
      await queue.enqueue(ctx.prisma, { type: "comms.send", payload: { channel: "sms", to: "x" } });
      await queue.enqueue(ctx.prisma, { type: "comms.send", payload: { channel: "email", to: "x@example.test" } });
      await queue.enqueue(ctx.prisma, { type: "comms.send", payload: { channel: "email", to: "x@example.test", subject: "s" } });
      await queue.enqueue(ctx.prisma, { type: "comms.send", payload: { channel: "whatsapp", to: "" } });
      await queue.enqueue(ctx.prisma, { type: "comms.send", payload: { channel: "whatsapp", to: "+1" } });
      expect((await worker.runOnce()).dead).toBe(5);
      expect(MemoryTransport.sentEmail).toHaveLength(0);
    });

    it("order notifications are off by default and send email + WhatsApp when switched on", async () => {
      const customer = await mkCustomer({ phone: "+15551234" });
      const order = await mkOrder(customer.id);
      await relay.runOnce();
      expect(await ctx.prisma.job.count()).toBe(0); // flag off: events consumed, nothing sent

      process.env.COMMS_ORDER_NOTIFICATIONS = "on";
      await http().patch(`/orders/${order.id}/status`).set("Authorization", admin()).send({ status: "confirmed" }).expect(200);
      await http().patch(`/orders/${order.id}/status`).set("Authorization", admin()).send({ status: "preparing" }).expect(200); // silent status
      await relay.runOnce();
      expect(await ctx.prisma.job.count()).toBe(2);
      await worker.runOnce();
      expect(MemoryTransport.sentEmail).toHaveLength(1);
      expect(MemoryTransport.sentEmail[0]).toMatchObject({ to: customer.email });
      expect(MemoryTransport.sentEmail[0].text).toContain("confirmed");
      expect(MemoryTransport.sentWhatsapp).toHaveLength(1);
      expect(MemoryTransport.sentWhatsapp[0].to).toBe("+15551234");
    });
  });

  describe("ops endpoints and queue health", () => {
    it("restricts queue stats to owner/admin/manager and retry-dead to owner/admin", async () => {
      await http().get("/v1/ops/queues").expect(401);
      await http().get("/v1/ops/queues").set("Authorization", bearer("customer")).expect(403);
      await http().get("/v1/ops/queues").set("Authorization", bearer("support")).expect(403);
      const res = await http().get("/v1/ops/queues").set("Authorization", bearer("manager")).expect(200);
      expect(res.body).toMatchObject({ queued: 0, running: 0, dead: 0, oldestDueAgeSeconds: 0, outboxPending: 0 });
      await http().post("/v1/ops/jobs/retry-dead").set("Authorization", bearer("manager")).send({}).expect(403);

      await queue.enqueue(ctx.prisma, { type: "t.dead", payload: {}, maxAttempts: 1 });
      await worker.runOnce(); // no handler, one attempt allowed: dead
      expect((await ctx.prisma.job.findFirstOrThrow()).status).toBe("dead");
      const out = await http().post("/v1/ops/jobs/retry-dead").set("Authorization", admin()).send({}).expect(201);
      expect(out.body).toEqual({ requeued: 1 });
    });

    it("/health/queue is 200 when current and 503 when the oldest due job is too old or a job is dead", async () => {
      process.env.JOB_QUEUE_AGE_ALERT_SECONDS = "300";
      try {
        await http().get("/health/queue").expect(200);
        await queue.enqueue(ctx.prisma, { type: "t.old", payload: {}, runAt: new Date(Date.now() - 10 * 60_000) });
        const res = await http().get("/health/queue").expect(503);
        expect(res.body.oldestDueAgeSeconds).toBeGreaterThanOrEqual(600);
        await ctx.prisma.job.deleteMany();
        await http().get("/health/queue").expect(200);
        await ctx.prisma.job.create({ data: { type: "t", payload: {}, status: "dead" } });
        await http().get("/health/queue").expect(503);
      } finally {
        delete process.env.JOB_QUEUE_AGE_ALERT_SECONDS;
      }
    });
  });
});
