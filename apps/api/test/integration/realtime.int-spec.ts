import * as request from "supertest";
import { randomUUID } from "crypto";
import { WebSocket } from "ws";
import { createTestApp, TestApp } from "./helpers/app";
import { bearer } from "./helpers/auth";
import { truncateAll } from "./helpers/db";
import { TicketService } from "../../src/realtime/ticket.service";
import { RealtimePublisher } from "../../src/realtime/realtime.publisher";
import { RealtimeBus } from "../../src/realtime/realtime-bus.service";

const ORIGIN = "http://localhost:3000";

describe("realtime: tickets, authorization and push (integration)", () => {
  let ctx: TestApp;
  let port: number;
  const open: WebSocket[] = [];
  const http = () => request(ctx.app.getHttpServer());

  beforeAll(async () => {
    ctx = await createTestApp();
    await ctx.app.listen(0);
    port = (ctx.app.getHttpServer().address() as { port: number }).port;
  });
  beforeEach(() => truncateAll(ctx.prisma));
  afterEach(() => {
    open.splice(0).forEach((s) => s.terminate());
  });
  afterAll(() => ctx.app.close());

  const ticketFor = async (auth?: string) => {
    const req = http().post("/v1/realtime/tickets");
    if (auth) req.set("Authorization", auth);
    return (await req.expect(200)).body.ticket as string;
  };

  /** Connects and buffers every message so tests can await specific ones without races. */
  const connect = (ticket: string, origin: string | undefined = ORIGIN) =>
    new Promise<{ ws: WebSocket; msgs: any[]; next: (pred: (m: any) => boolean, ms?: number) => Promise<any> }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(ticket)}`, { headers: origin ? { Origin: origin } : {} });
      open.push(ws);
      const msgs: any[] = [];
      const waiters: { pred: (m: any) => boolean; res: (m: any) => void }[] = [];
      ws.on("message", (raw) => {
        const m = JSON.parse((raw as Buffer).toString("utf8"));
        msgs.push(m);
        waiters.filter((w) => w.pred(m)).forEach((w) => w.res(m));
      });
      const next = (pred: (m: any) => boolean, ms = 3000) => {
        const hit = msgs.find(pred);
        if (hit) return Promise.resolve(hit);
        return new Promise<any>((res, rej) => {
          waiters.push({ pred, res });
          setTimeout(() => rej(new Error(`timeout; saw ${JSON.stringify(msgs)}`)), ms);
        });
      };
      ws.once("open", () => resolve({ ws, msgs, next }));
      ws.once("unexpected-response", (_req, res) => reject(Object.assign(new Error(`http ${res.statusCode}`), { status: res.statusCode })));
      ws.once("error", () => undefined);
    });

  const statusOf = (ticket: string, origin?: string) => connect(ticket, origin).then(() => 101, (e) => e.status as number);

  const mkUser = (role: string) => ctx.prisma.user.create({ data: { name: role, email: `${role}-${randomUUID()}@example.test`, role: role as never, passwordHash: "x" } });
  const mkOrder = async (customerId: string, extra: Record<string, unknown> = {}) =>
    ctx.prisma.order.create({
      data: {
        customerId, status: "pending", deliveryAddress: "1 Test St", total: 0, subtotal: 0, deliveryFee: 0, discountTotal: 0,
        totalMinor: 0, subtotalMinor: 0, deliveryFeeMinor: 0, discountTotalMinor: 0, ...extra
      } as never
    });

  describe("tickets", () => {
    it("issues anonymous and authenticated tickets, stored hashed", async () => {
      const anon = await ticketFor();
      const authed = await ticketFor(bearer("customer", "u1"));
      const rows = await ctx.prisma.realtimeTicket.findMany();
      expect(rows).toHaveLength(2);
      expect(rows.map((r) => r.tokenHash)).not.toContain(anon);
      expect(rows.find((r) => r.subjectId === "u1")?.role).toBe("customer");
      expect(authed).not.toBe(anon);
    });

    it("is single-use", async () => {
      const ticket = await ticketFor();
      const first = await connect(ticket);
      expect(first.ws.readyState).toBe(WebSocket.OPEN);
      expect(await statusOf(ticket)).toBe(401);
    });

    it("expires", async () => {
      const svc = ctx.app.get(TicketService);
      const { ticket } = await svc.issue({ id: null, role: null }, new Date(Date.now() - 10 * 60_000));
      expect(await statusOf(ticket)).toBe(401);
    });

    it("rejects missing and forged tickets, wrong path, and foreign origins", async () => {
      expect(await statusOf("")).toBe(401);
      expect(await statusOf("forged-ticket")).toBe(401);
      const ticket = await ticketFor();
      expect(await statusOf(ticket, "https://evil.example")).toBe(403);
      // the ticket was not consumed by the origin rejection
      expect(await statusOf(ticket)).toBe(101);
    });
  });

  describe("subscribe authorization", () => {
    it("lets an anonymous visitor hear the menu but not staff channels or orders", async () => {
      const c = await connect(await ticketFor());
      await c.next((m) => m.type === "ready");
      const customer = await mkUser("customer");
      const order = await mkOrder(customer.id);
      c.ws.send(JSON.stringify({ type: "subscribe", channel: "menu" }));
      await c.next((m) => m.type === "subscribed" && m.channel === "menu");
      c.ws.send(JSON.stringify({ type: "subscribe", channel: "staff:orders" }));
      expect((await c.next((m) => m.type === "error" && m.channel === "staff:orders")).code).toBe("forbidden");
      c.ws.send(JSON.stringify({ type: "subscribe", channel: `order:${order.id}` }));
      expect((await c.next((m) => m.type === "error" && m.channel === `order:${order.id}`)).code).toBe("forbidden");
    });

    it("hides other customers' orders and threads", async () => {
      const owner = await mkUser("customer");
      const stranger = await mkUser("customer");
      const order = await mkOrder(owner.id);
      const thread = await ctx.prisma.chatThread.create({ data: { orderId: order.id } });
      const s = await connect(await ticketFor(bearer("customer", stranger.id)));
      s.ws.send(JSON.stringify({ type: "subscribe", channel: `order:${order.id}` }));
      expect((await s.next((m) => m.type === "error" && m.channel === `order:${order.id}`)).code).toBe("not_found");
      s.ws.send(JSON.stringify({ type: "subscribe", channel: `chat:${thread.id}` }));
      expect((await s.next((m) => m.type === "error" && m.channel === `chat:${thread.id}`)).code).toBe("not_found");
      s.ws.send(JSON.stringify({ type: "subscribe", channel: `order:${randomUUID()}` }));
      await s.next((m) => m.type === "error" && m.code === "not_found" && m.channel !== `order:${order.id}`);
    });

    it("lets the owner subscribe and gives a snapshot of the current state", async () => {
      const owner = await mkUser("customer");
      const order = await mkOrder(owner.id);
      await ctx.prisma.trackingUpdate.create({ data: { orderId: order.id, lat: 23.7, lng: 90.4, status: "pending" } });
      const c = await connect(await ticketFor(bearer("customer", owner.id)));
      c.ws.send(JSON.stringify({ type: "subscribe", channel: `order:${order.id}` }));
      await c.next((m) => m.type === "subscribed");
      expect((await c.next((m) => m.event === "order.status")).data.status).toBe("pending");
      expect((await c.next((m) => m.event === "tracking.update")).data.lat).toBe(23.7);
    });

    it("only staff may hear staff:orders", async () => {
      const c = await connect(await ticketFor(bearer("manager", "m1")));
      c.ws.send(JSON.stringify({ type: "subscribe", channel: "staff:orders" }));
      await c.next((m) => m.type === "subscribed");
    });
  });

  describe("client frames", () => {
    it("rejects legacy writes and closes after repeated garbage", async () => {
      const c = await connect(await ticketFor());
      c.ws.send(JSON.stringify({ event: "chat.message", data: { message: "hi" } }));
      expect((await c.next((m) => m.type === "error")).code).toBe("unsupported");
      const closed = new Promise<number>((res) => c.ws.once("close", (code) => res(code)));
      for (let i = 0; i < 6; i++) c.ws.send("not json");
      expect(await closed).toBe(1008);
    });

    it("caps subscriptions per socket", async () => {
      const staff = await connect(await ticketFor(bearer("admin", "a1")));
      const orderOwner = await mkUser("customer");
      const ids: string[] = [];
      for (let i = 0; i < 21; i++) ids.push((await mkOrder(orderOwner.id)).id);
      ids.forEach((id) => staff.ws.send(JSON.stringify({ type: "subscribe", channel: `order:${id}` })));
      await staff.next((m) => m.code === "too_many_subscriptions");
    });
  });

  describe("push", () => {
    it("delivers an order status change to the owner and staff, only after commit", async () => {
      const owner = await mkUser("customer");
      const order = await mkOrder(owner.id);
      const c = await connect(await ticketFor(bearer("customer", owner.id)));
      const staff = await connect(await ticketFor(bearer("admin", "a1")));
      c.ws.send(JSON.stringify({ type: "subscribe", channel: `order:${order.id}` }));
      staff.ws.send(JSON.stringify({ type: "subscribe", channel: "staff:orders" }));
      await c.next((m) => m.type === "subscribed");
      await staff.next((m) => m.type === "subscribed");

      await http().patch(`/orders/${order.id}/status`).set("Authorization", bearer("admin", "a1")).send({ status: "confirmed" }).expect(200);
      const ev = await c.next((m) => m.event === "order.status" && m.data.status === "confirmed");
      expect(ev.channel).toBe(`order:${order.id}`);
      await staff.next((m) => m.event === "order.status" && m.data.orderId === order.id);
    });

    it("does not deliver when the transaction rolls back", async () => {
      const c = await connect(await ticketFor());
      c.ws.send(JSON.stringify({ type: "subscribe", channel: "menu" }));
      await c.next((m) => m.type === "subscribed");
      const publisher = ctx.app.get(RealtimePublisher);
      await expect(
        ctx.prisma.$transaction(async (tx) => {
          await publisher.publish(tx, "menu", "menu.rolled_back", {});
          throw new Error("boom");
        })
      ).rejects.toThrow("boom");
      await ctx.prisma.$transaction((tx) => publisher.publish(tx, "menu", "menu.committed", {}));
      await c.next((m) => m.event === "menu.committed");
      expect(c.msgs.some((m) => m.event === "menu.rolled_back")).toBe(false);
    });

    it("fans out events published by another instance (raw NOTIFY on the shared channel)", async () => {
      const c = await connect(await ticketFor());
      c.ws.send(JSON.stringify({ type: "subscribe", channel: "menu" }));
      await c.next((m) => m.type === "subscribed");
      const bus = ctx.app.get(RealtimeBus);
      const payload = JSON.stringify({ event: "menu.remote", channel: "menu", data: { x: 1 }, ts: Date.now(), id: randomUUID() });
      await ctx.prisma.$executeRawUnsafe(`SELECT pg_notify('${bus.channelName}', $1)`, payload);
      expect((await c.next((m) => m.event === "menu.remote")).data).toEqual({ x: 1 });
    });

    it("pushes menu changes", async () => {
      const c = await connect(await ticketFor());
      c.ws.send(JSON.stringify({ type: "subscribe", channel: "menu" }));
      await c.next((m) => m.type === "subscribed");
      await http()
        .post("/menu")
        .set("Authorization", bearer("admin", "a1"))
        .send({ name: "Pizza", description: "d", price: 9, category: "main", image: "/x.png", available: true, prepTime: 10, tags: [] })
        .expect(201);
      await c.next((m) => m.event === "menu.created");
    });
  });

  describe("tracking writes", () => {
    it("lets the assigned rider report location, pushes it, and refuses others", async () => {
      const owner = await mkUser("customer");
      const riderUser = await mkUser("rider");
      const other = await mkUser("rider");
      const profile = await ctx.prisma.riderProfile.create({ data: { userId: riderUser.id } });
      await ctx.prisma.riderProfile.create({ data: { userId: other.id } });
      const order = await mkOrder(owner.id, { assignedRiderId: profile.id, status: "on_delivery" });
      const c = await connect(await ticketFor(bearer("customer", owner.id)));
      c.ws.send(JSON.stringify({ type: "subscribe", channel: `order:${order.id}` }));
      await c.next((m) => m.type === "subscribed");

      await http().post("/v1/tracking/updates").set("Authorization", bearer("rider", other.id)).send({ orderId: order.id, lat: 1, lng: 2 }).expect(404);
      await http().post("/v1/tracking/updates").set("Authorization", bearer("customer", owner.id)).send({ orderId: order.id, lat: 1, lng: 2 }).expect(403);
      await http().post("/v1/tracking/updates").set("Authorization", bearer("rider", riderUser.id)).send({ orderId: order.id, lat: 91, lng: 2 }).expect(400);
      await http().post("/v1/tracking/updates").set("Authorization", bearer("rider", riderUser.id)).send({ orderId: order.id, lat: 23.8, lng: 90.4 }).expect(201);
      expect((await c.next((m) => m.event === "tracking.update")).data.lat).toBe(23.8);
      expect(await ctx.prisma.trackingUpdate.count({ where: { orderId: order.id } })).toBe(1);

      await ctx.prisma.order.update({ where: { id: order.id }, data: { status: "delivered" } });
      await http().post("/v1/tracking/updates").set("Authorization", bearer("rider", riderUser.id)).send({ orderId: order.id, lat: 1, lng: 2 }).expect(409);
    });
  });

  describe("chat", () => {
    it("takes the sender from the session, checks access, and pushes the message", async () => {
      const owner = await mkUser("customer");
      const stranger = await mkUser("customer");
      const order = await mkOrder(owner.id);
      const thread = await ctx.prisma.chatThread.create({ data: { orderId: order.id } });
      const c = await connect(await ticketFor(bearer("customer", owner.id)));
      c.ws.send(JSON.stringify({ type: "subscribe", channel: `chat:${thread.id}` }));
      await c.next((m) => m.type === "subscribed");

      await http().post("/chat/messages").set("Authorization", bearer("customer", stranger.id)).send({ threadId: thread.id, message: "hi" }).expect(404);
      await http().get(`/chat/threads/${thread.id}/messages`).set("Authorization", bearer("customer", stranger.id)).expect(404);
      const res = await http()
        .post("/chat/messages")
        .set("Authorization", bearer("customer", owner.id))
        .send({ threadId: thread.id, message: "where is my food", senderRole: "owner", senderName: "Boss" })
        .expect((r) => expect([201, 400]).toContain(r.status));
      if (res.status === 400) {
        // The global ValidationPipe forbids unknown fields: impersonation attempts are rejected outright.
        const ok = await http().post("/chat/messages").set("Authorization", bearer("customer", owner.id)).send({ threadId: thread.id, message: "where is my food" }).expect(201);
        expect(ok.body.senderRole).toBe("customer");
      } else {
        expect(res.body.senderRole).toBe("customer");
      }
      const ev = await c.next((m) => m.event === "chat.message");
      expect(ev.data.message).toBe("where is my food");
      expect(ev.data.senderRole).toBe("customer");
    });
  });

  describe("ops", () => {
    it("exposes connection stats to staff only", async () => {
      await connect(await ticketFor());
      await http().get("/v1/ops/realtime").expect(401);
      await http().get("/v1/ops/realtime").set("Authorization", bearer("customer", "c")).expect(403);
      const res = await http().get("/v1/ops/realtime").set("Authorization", bearer("admin", "a")).expect(200);
      expect(res.body.connections).toBeGreaterThanOrEqual(1);
      expect(res.body.bus.listening).toBe(true);
    });

    it("serves the admin notifications monitor from MessageLog", async () => {
      await ctx.prisma.messageLog.create({ data: { jobId: randomUUID(), channel: "email", recipient: "a@b.test", provider: "memory", status: "failed", error: "boom", attempts: 3 } });
      await http().get("/notifications/status").set("Authorization", bearer("customer", "c")).expect(403);
      const res = await http().get("/notifications/status?status=failed").set("Authorization", bearer("admin", "a")).expect(200);
      expect(res.body.counts.failed).toBe(1);
      expect(res.body.latest[0]).toMatchObject({ channel: "email", status: "failed", lastError: "boom" });
      expect(JSON.stringify(res.body)).not.toContain("a@b.test");
      await http().post("/notifications/retry").set("Authorization", bearer("admin", "a")).expect(200);
    });
  });
});
