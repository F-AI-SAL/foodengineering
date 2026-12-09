import { InvalidWebhookError } from "../payment-provider";
import { computeSignature } from "./stripe-signature";
import { StripeProvider, normalizeStripeEvent } from "./stripe.provider";

type Call = { url: string; init: any };

function stripe(responses: any[], extra: Partial<ConstructorParameters<typeof StripeProvider>[0]> = {}) {
  const calls: Call[] = [];
  const provider = new StripeProvider({
    secretKey: "sk_test_x",
    webhookSecret: "whsec_x",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      const next = responses.shift();
      return { ok: next.status === undefined || next.status < 400, status: next.status ?? 200, json: async () => next.body };
    },
    ...extra
  });
  return { provider, calls };
}

describe("StripeProvider", () => {
  it("creates a hosted checkout with server-side amount, idempotency key and metadata", async () => {
    const { provider, calls } = stripe([{ body: { id: "cs_1", url: "https://checkout.stripe.test/cs_1", expires_at: 1_900_000_000 } }]);
    const out = await provider.createCheckout({ paymentId: "pay-1", orderId: "ord-1", amountMinor: 2348, currency: "USD", description: "Order #1", successUrl: "https://a/ok", cancelUrl: "https://a/no" });
    expect(out).toEqual({ providerRef: "cs_1", checkoutUrl: "https://checkout.stripe.test/cs_1", expiresAt: new Date(1_900_000_000_000) });
    const [call] = calls;
    expect(call.url).toBe("https://api.stripe.com/v1/checkout/sessions");
    expect(call.init.headers).toMatchObject({ Authorization: "Bearer sk_test_x", "Idempotency-Key": "checkout-pay-1" });
    const form = new URLSearchParams(call.init.body);
    expect(form.get("line_items[0][price_data][unit_amount]")).toBe("2348");
    expect(form.get("line_items[0][price_data][currency]")).toBe("usd");
    expect(form.get("client_reference_id")).toBe("pay-1");
    expect(form.get("metadata[orderId]")).toBe("ord-1");
  });

  it("surfaces provider errors and refuses a session without a url", async () => {
    const a = stripe([{ status: 402, body: { error: { message: "card_declined" } } }]);
    await expect(a.provider.createCheckout({ paymentId: "p", orderId: "o", amountMinor: 1, currency: "USD", description: "d", successUrl: "s", cancelUrl: "c" })).rejects.toThrow("402 card_declined");
    const b = stripe([{ body: { id: "cs_x" } }]);
    await expect(b.provider.createCheckout({ paymentId: "p", orderId: "o", amountMinor: 1, currency: "USD", description: "d", successUrl: "s", cancelUrl: "c" })).rejects.toThrow("without id or url");
  });

  it("refunds against the session's payment intent with our refund id as idempotency key and metadata", async () => {
    const { provider, calls } = stripe([{ body: { id: "cs_1", payment_intent: "pi_1" } }, { body: { id: "re_1", status: "pending" } }]);
    const out = await provider.refund({ refundId: "ref-1", paymentRef: "cs_1", amountMinor: 500 });
    expect(out).toEqual({ providerRef: "re_1", status: "pending" });
    expect(calls[0].url).toBe("https://api.stripe.com/v1/checkout/sessions/cs_1");
    const form = new URLSearchParams(calls[1].init.body);
    expect(form.get("payment_intent")).toBe("pi_1");
    expect(form.get("amount")).toBe("500");
    expect(form.get("metadata[refundId]")).toBe("ref-1");
    expect(calls[1].init.headers["Idempotency-Key"]).toBe("refund-ref-1");
  });

  it("maps refund statuses and rejects an unpaid session", async () => {
    for (const [status, expected] of [["succeeded", "succeeded"], ["failed", "failed"], ["canceled", "failed"], ["requires_action", "pending"]] as const) {
      const { provider } = stripe([{ body: { payment_intent: "pi" } }, { body: { id: "re", status } }]);
      expect((await provider.refund({ refundId: "r", paymentRef: "cs", amountMinor: 1 })).status).toBe(expected);
    }
    const { provider } = stripe([{ body: { id: "cs" } }]);
    await expect(provider.refund({ refundId: "r", paymentRef: "cs", amountMinor: 1 })).rejects.toThrow("no payment_intent");
  });

  it("lists charges across pages with refunds and statuses", async () => {
    const { provider, calls } = stripe([
      { body: { has_more: true, data: [{ id: "cs_1", payment_status: "paid", amount_total: 1000, currency: "usd", created: 1_800_000_000, payment_intent: { latest_charge: { amount_refunded: 250 } } }] } },
      { body: { has_more: false, data: [{ id: "cs_2", payment_status: "unpaid", status: "expired", amount_total: 500, currency: "usd", created: 1_800_000_100 }, { id: "cs_3", payment_status: "unpaid", status: "open", created: 1_800_000_200 }] } }
    ]);
    const out = await provider.listCharges(new Date(1_799_000_000_000), new Date(1_801_000_000_000));
    expect(out.map((c) => [c.paymentRef, c.status, c.amountMinor, c.currency, c.refundedMinor])).toEqual([
      ["cs_1", "succeeded", 1000, "USD", 250],
      ["cs_2", "canceled", 500, "USD", 0],
      ["cs_3", "pending", 0, "", 0]
    ]);
    expect(calls[1].url).toContain("starting_after=cs_1");
    expect(calls[0].url).toContain("created%5Bgte%5D=1799000000");
  });

  it("stops with an error instead of paging forever", async () => {
    const page = { body: { has_more: true, data: [{ id: "x", created: 1 }] } };
    const { provider } = stripe(Array.from({ length: 101 }, () => page));
    await expect(provider.listCharges(new Date(0), new Date(1000))).rejects.toThrow("exceeded 100 pages");
    const { provider: empty } = stripe([{ body: { has_more: true, data: [] } }]);
    expect(await empty.listCharges(new Date(0), new Date(1000))).toEqual([]);
  });

  it("verifies webhooks end to end and rejects forgeries and junk", () => {
    const { provider } = stripe([]);
    const body = Buffer.from(JSON.stringify({ id: "evt_1", type: "checkout.session.expired", created: 1_800_000_000, data: { object: { id: "cs_1" } } }));
    const t = Math.floor(Date.now() / 1000);
    const headers = { "stripe-signature": `t=${t},v1=${computeSignature("whsec_x", t, body)}` };
    expect(provider.verifyWebhook(body, headers)).toMatchObject({ id: "evt_1", type: "payment.canceled", paymentRef: "cs_1" });
    expect(() => provider.verifyWebhook(body, { "stripe-signature": `t=${t},v1=${"00".repeat(32)}` })).toThrow(InvalidWebhookError);
    expect(() => provider.verifyWebhook(body, {})).toThrow(InvalidWebhookError);
    const junk = Buffer.from("not json");
    expect(() => provider.verifyWebhook(junk, { "stripe-signature": `t=${t},v1=${computeSignature("whsec_x", t, junk)}` })).toThrow("not JSON");
    const noId = Buffer.from("{}");
    expect(() => provider.verifyWebhook(noId, { "stripe-signature": `t=${t},v1=${computeSignature("whsec_x", t, noId)}` })).toThrow("missing id");
  });
});

describe("StripeProvider default transport", () => {
  it("uses the global fetch when none is injected", async () => {
    const spy = jest.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: "cs_9", url: "https://x" }) } as Response);
    try {
      const provider = new StripeProvider({ secretKey: "sk", webhookSecret: "wh" });
      const out = await provider.createCheckout({ paymentId: "p", orderId: "o", amountMinor: 1, currency: "USD", description: "d", successUrl: "s", cancelUrl: "c" });
      expect(out.providerRef).toBe("cs_9");
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("tolerates a non-JSON error body", async () => {
    const provider = new StripeProvider({
      secretKey: "sk",
      webhookSecret: "wh",
      fetchImpl: async () => ({ ok: false, status: 502, json: async () => Promise.reject(new Error("not json")) })
    });
    await expect(provider.refund({ refundId: "r", paymentRef: "cs", amountMinor: 1 })).rejects.toThrow("502");
  });
});

describe("normalizeStripeEvent", () => {
  const ev = (type: string, object: any) => ({ id: "evt", type, created: 1_800_000_000, data: { object } });

  it("only treats a paid session as success; delayed methods succeed later", () => {
    expect(normalizeStripeEvent(ev("checkout.session.completed", { id: "cs", payment_status: "paid", amount_total: 900, currency: "usd" }))).toMatchObject({ type: "payment.succeeded", paymentRef: "cs", amountMinor: 900, currency: "USD" });
    expect(normalizeStripeEvent(ev("checkout.session.completed", { id: "cs", payment_status: "unpaid" })).type).toBe("ignored");
    expect(normalizeStripeEvent(ev("checkout.session.async_payment_succeeded", { id: "cs", amount_total: 5, currency: "eur" })).type).toBe("payment.succeeded");
    expect(normalizeStripeEvent(ev("checkout.session.async_payment_failed", { id: "cs" })).type).toBe("payment.failed");
    expect(normalizeStripeEvent(ev("checkout.session.expired", { id: "cs" })).type).toBe("payment.canceled");
  });

  it("maps refund updates and ignores unrelated or in-flight ones", () => {
    expect(normalizeStripeEvent(ev("refund.updated", { id: "re", status: "succeeded", amount: 300, currency: "usd", metadata: { refundId: "r1" } }))).toMatchObject({ type: "refund.succeeded", refundRef: "re", refundId: "r1", amountMinor: 300 });
    expect(normalizeStripeEvent(ev("charge.refund.updated", { id: "re", status: "failed" })).type).toBe("refund.failed");
    expect(normalizeStripeEvent(ev("refund.created", { id: "re", status: "canceled" })).type).toBe("refund.failed");
    expect(normalizeStripeEvent(ev("refund.updated", { id: "re", status: "pending" })).type).toBe("ignored");
    expect(normalizeStripeEvent(ev("customer.created", {})).type).toBe("ignored");
    expect(normalizeStripeEvent({ id: "e", type: "customer.created" }).occurredAt).toBeInstanceOf(Date);
  });
});
