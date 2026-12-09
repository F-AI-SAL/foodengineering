import { decideSubscribe, formatChannel, isStaff, parseChannel } from "./channels";
import { MAX_FRAME_BYTES, MAX_NOTIFY_BYTES, encodeEvent, parseClientFrame } from "./protocol";
import { notifyChannelName, pgConnectionString } from "./realtime-bus.service";
import { originAllowed } from "./realtime-hub.service";
import { ticketTtlSeconds } from "./ticket.service";

const ID = "11111111-1111-4111-8111-111111111111";
const opts = { publicOrderTracking: false };

describe("parseChannel / formatChannel", () => {
  it.each(["menu", "staff:orders", `order:${ID}`, `chat:${ID}`])("round-trips %s", (name) => {
    const parsed = parseChannel(name);
    expect(parsed).not.toBeNull();
    expect(formatChannel(parsed!)).toBe(name);
  });
  it.each([undefined, 5, "", "order", "order:x", `order:${ID}:x`, `user:${ID}`, `order:${ID}`.padEnd(80, "a")])("rejects %p", (name) => {
    expect(parseChannel(name)).toBeNull();
  });
  it("lowercases ids", () => {
    expect(parseChannel(`order:${ID.toUpperCase()}`)).toEqual({ kind: "order", id: ID });
  });
});

describe("decideSubscribe", () => {
  const order = { customerId: "cust", riderUserId: "rider1" };
  const order$ = parseChannel(`order:${ID}`)!;
  const chat$ = parseChannel(`chat:${ID}`)!;
  const anon = { id: null, role: null };
  it("menu is public", () => expect(decideSubscribe(anon, { kind: "menu" }, null, opts)).toBe("allow"));
  it("staff:orders is staff only", () => {
    expect(decideSubscribe({ id: "s", role: "support" }, { kind: "staff-orders" }, null, opts)).toBe("allow");
    expect(decideSubscribe({ id: "c", role: "customer" }, { kind: "staff-orders" }, null, opts)).toBe("deny");
    expect(decideSubscribe(anon, { kind: "staff-orders" }, null, opts)).toBe("deny");
  });
  it("unknown order is not_found for everyone", () => {
    expect(decideSubscribe({ id: "s", role: "admin" }, order$, null, opts)).toBe("not_found");
  });
  it("owner and staff may listen, strangers get not_found", () => {
    expect(decideSubscribe({ id: "cust", role: "customer" }, order$, order, opts)).toBe("allow");
    expect(decideSubscribe({ id: "cust", role: "customer" }, chat$, order, opts)).toBe("allow");
    expect(decideSubscribe({ id: "m", role: "manager" }, chat$, order, opts)).toBe("allow");
    expect(decideSubscribe({ id: "other", role: "customer" }, order$, order, opts)).toBe("not_found");
  });
  it("the assigned rider may track but not read chat", () => {
    expect(decideSubscribe({ id: "rider1", role: "rider" }, order$, order, opts)).toBe("allow");
    expect(decideSubscribe({ id: "rider1", role: "rider" }, chat$, order, opts)).toBe("not_found");
    expect(decideSubscribe({ id: "rider2", role: "rider" }, order$, order, opts)).toBe("not_found");
  });
  it("anonymous visitors only track when the deployment opts in, never chat", () => {
    expect(decideSubscribe(anon, order$, order, opts)).toBe("deny");
    expect(decideSubscribe(anon, order$, order, { publicOrderTracking: true })).toBe("allow");
    expect(decideSubscribe(anon, chat$, order, { publicOrderTracking: true })).toBe("deny");
  });
  it("isStaff", () => {
    expect(isStaff(null)).toBe(false);
    expect(isStaff("owner")).toBe(true);
    expect(isStaff("rider")).toBe(false);
  });
});

describe("parseClientFrame", () => {
  it("accepts subscribe, unsubscribe and pong", () => {
    expect(parseClientFrame('{"type":"subscribe","channel":"menu"}')).toEqual({ ok: true, frame: { type: "subscribe", channel: "menu" } });
    expect(parseClientFrame('{"type":"unsubscribe","channel":"menu"}').ok).toBe(true);
    expect(parseClientFrame('{"type":"pong"}').ok).toBe(true);
  });
  it("rejects legacy client writes", () => {
    expect(parseClientFrame('{"event":"chat.message","data":{}}')).toEqual({ ok: false, code: "unsupported" });
    expect(parseClientFrame('{"type":"tracking.update"}')).toEqual({ ok: false, code: "unsupported" });
  });
  it.each(["nope", "[]", "null", "5", '{"type":"subscribe"}', '{"type":"subscribe","channel":""}', '{"type":"subscribe","channel":3}'])("bad frame %s", (raw) => {
    expect(parseClientFrame(raw)).toEqual({ ok: false, code: "bad_frame" });
  });
  it("rejects oversized frames", () => {
    expect(parseClientFrame("x".repeat(MAX_FRAME_BYTES + 1))).toEqual({ ok: false, code: "frame_too_large" });
  });
});

describe("encodeEvent", () => {
  const base = { event: "e", channel: "menu", ts: 1, id: "i" };
  it("passes small events through", () => {
    expect(JSON.parse(encodeEvent({ ...base, data: { a: 1 } }))).toEqual({ ...base, data: { a: 1 } });
  });
  it("truncates oversized payloads", () => {
    const out = JSON.parse(encodeEvent({ ...base, data: "x".repeat(MAX_NOTIFY_BYTES) }));
    expect(out.truncated).toBe(true);
    expect(out.data).toBeNull();
  });
});

describe("bus helpers", () => {
  it("strips the prisma schema param", () => {
    expect(pgConnectionString("postgresql://u:p@h:5432/db?schema=s1&sslmode=require")).toBe("postgresql://u:p@h:5432/db?sslmode=require");
  });
  it("isolates notify channels per schema", () => {
    expect(notifyChannelName("postgresql://u@h/db?schema=Test-1")).toBe("realtime_test_1");
    expect(notifyChannelName("postgresql://u@h/db")).toBe("realtime_public");
    expect(notifyChannelName(`postgresql://u@h/db?schema=${"a".repeat(100)}`).length).toBeLessThanOrEqual(63);
  });
});

describe("originAllowed", () => {
  it("allows listed origins and header-less clients only", () => {
    expect(originAllowed("https://app.test", ["https://app.test"])).toBe(true);
    expect(originAllowed("https://evil.test", ["https://app.test"])).toBe(false);
    expect(originAllowed(undefined, ["https://app.test"])).toBe(true);
    expect(originAllowed("https://app.test", [])).toBe(false);
  });
});

describe("ticketTtlSeconds", () => {
  it("defaults and clamps", () => {
    expect(ticketTtlSeconds(undefined)).toBe(30);
    expect(ticketTtlSeconds("abc")).toBe(30);
    expect(ticketTtlSeconds("1")).toBe(5);
    expect(ticketTtlSeconds("9999")).toBe(120);
    expect(ticketTtlSeconds("45")).toBe(45);
  });
});
