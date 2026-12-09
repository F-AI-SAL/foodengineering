import { mapLegacyNotification } from "./legacy-import";

const row = (channel: string, payloadJson: unknown) => ({ id: "abc", channel, payloadJson, status: "queued" });

describe("mapLegacyNotification", () => {
  it("maps email and whatsapp with an idempotent dedupe key", () => {
    expect(mapLegacyNotification(row("email", { to: "a@b.test", subject: "s", text: "t" }))).toEqual({
      ok: true, dedupeKey: "legacy-notification:abc", payload: { channel: "email", to: "a@b.test", subject: "s", text: "t" }
    });
    expect(mapLegacyNotification(row("email", { to: "a@b.test", subject: "s", html: "<p>x</p>" })).ok).toBe(true);
    expect(mapLegacyNotification(row("whatsapp", { to: "+8801", body: "hi" }))).toEqual({
      ok: true, dedupeKey: "legacy-notification:abc", payload: { channel: "whatsapp", to: "+8801", body: "hi" }
    });
  });
  it.each([
    ["email", { subject: "s", text: "t" }, "missing recipient"],
    ["email", { to: "a", text: "t" }, "missing subject"],
    ["email", { to: "a", subject: "s" }, "missing body"],
    ["whatsapp", { body: "x" }, "missing recipient"],
    ["whatsapp", { to: "a" }, "missing body"],
    ["sms", { to: "a" }, 'unknown channel "sms"']
  ])("skips %s %j: %s", (channel, payload, reason) => {
    expect(mapLegacyNotification(row(channel, payload))).toEqual({ ok: false, reason });
  });
  it("tolerates a null payload", () => {
    expect(mapLegacyNotification(row("email", null)).ok).toBe(false);
  });
});
