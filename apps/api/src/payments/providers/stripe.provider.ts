import {
  CheckoutRequest,
  CheckoutResult,
  InvalidWebhookError,
  NormalizedEvent,
  PaymentProvider,
  ProviderCharge,
  RefundRequest
} from "../payment-provider";
import { verifySignature } from "./stripe-signature";

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<any>;
}>;

export interface StripeOptions {
  secretKey: string;
  webhookSecret: string;
  toleranceSeconds?: number;
  baseUrl?: string;
  fetchImpl?: FetchLike;
}

const API_TIMEOUT_MS = 15_000;

/**
 * Stripe Checkout (hosted page). Written against Stripe's documented REST API and webhook signature scheme using plain
 * `fetch`, so no SDK is added. NOT YET VERIFIED AGAINST A LIVE OR TEST-MODE STRIPE ACCOUNT: run the staging checklist in
 * docs/runbooks/payments.md (test keys + `stripe listen`) before enabling it.
 */
export class StripeProvider implements PaymentProvider {
  readonly name = "stripe";
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(private readonly options: StripeOptions) {
    this.baseUrl = options.baseUrl ?? "https://api.stripe.com";
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init) as ReturnType<FetchLike>);
  }

  private async call(method: "GET" | "POST", path: string, params?: URLSearchParams, idempotencyKey?: string): Promise<any> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
    try {
      const url = `${this.baseUrl}${path}${method === "GET" && params ? `?${params}` : ""}`;
      const res = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.options.secretKey}`,
          ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {})
        },
        body: method === "POST" ? params?.toString() : undefined,
        signal: controller.signal
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(`stripe ${method} ${path} failed: ${res.status} ${body?.error?.message ?? ""}`.trim());
      }
      return body;
    } finally {
      clearTimeout(timer);
    }
  }

  async createCheckout(r: CheckoutRequest): Promise<CheckoutResult> {
    const p = new URLSearchParams({
      mode: "payment",
      success_url: r.successUrl,
      cancel_url: r.cancelUrl,
      client_reference_id: r.paymentId,
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": r.currency.toLowerCase(),
      "line_items[0][price_data][unit_amount]": String(r.amountMinor),
      "line_items[0][price_data][product_data][name]": r.description,
      "metadata[paymentId]": r.paymentId,
      "metadata[orderId]": r.orderId,
      "payment_intent_data[metadata][paymentId]": r.paymentId,
      "payment_intent_data[metadata][orderId]": r.orderId
    });
    const s = await this.call("POST", "/v1/checkout/sessions", p, `checkout-${r.paymentId}`);
    if (!s?.id || !s?.url) throw new Error("stripe returned a session without id or url");
    return { providerRef: s.id, checkoutUrl: s.url, expiresAt: s.expires_at ? new Date(s.expires_at * 1000) : undefined };
  }

  verifyWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): NormalizedEvent {
    const header = headers["stripe-signature"];
    verifySignature(this.options.webhookSecret, typeof header === "string" ? header : undefined, rawBody, Date.now(), this.options.toleranceSeconds);
    let event: any;
    try {
      event = JSON.parse(rawBody.toString("utf8"));
    } catch {
      throw new InvalidWebhookError("body is not JSON");
    }
    if (typeof event?.id !== "string" || typeof event?.type !== "string") throw new InvalidWebhookError("missing id or type");
    return normalizeStripeEvent(event);
  }

  async refund(r: RefundRequest) {
    // Refunds are issued against the PaymentIntent, which the checkout session carries once paid.
    const session = await this.call("GET", `/v1/checkout/sessions/${encodeURIComponent(r.paymentRef)}`);
    if (!session?.payment_intent) throw new Error("stripe session has no payment_intent (not paid yet?)");
    const p = new URLSearchParams({
      payment_intent: String(session.payment_intent),
      amount: String(r.amountMinor),
      "metadata[refundId]": r.refundId
    });
    const out = await this.call("POST", "/v1/refunds", p, `refund-${r.refundId}`);
    const status = out.status === "succeeded" ? "succeeded" : out.status === "failed" || out.status === "canceled" ? "failed" : "pending";
    return { providerRef: String(out.id), status } as const;
  }

  async listCharges(from: Date, to: Date): Promise<ProviderCharge[]> {
    const out: ProviderCharge[] = [];
    let startingAfter: string | undefined;
    for (let page = 0; page < 100; page++) {
      const p = new URLSearchParams({
        "created[gte]": String(Math.floor(from.getTime() / 1000)),
        "created[lt]": String(Math.floor(to.getTime() / 1000)),
        limit: "100",
        "expand[]": "data.payment_intent.latest_charge"
      });
      if (startingAfter) p.set("starting_after", startingAfter);
      const res = await this.call("GET", "/v1/checkout/sessions", p);
      for (const s of res.data ?? []) {
        out.push({
          paymentRef: s.id,
          status: s.payment_status === "paid" ? "succeeded" : s.status === "expired" ? "canceled" : "pending",
          amountMinor: s.amount_total ?? 0,
          currency: String(s.currency ?? "").toUpperCase(),
          refundedMinor: s.payment_intent?.latest_charge?.amount_refunded ?? 0,
          createdAt: new Date((s.created ?? 0) * 1000)
        });
      }
      if (!res.has_more || !res.data?.length) return out;
      startingAfter = res.data[res.data.length - 1].id;
    }
    throw new Error("stripe listing exceeded 100 pages: narrow the reconciliation window");
  }
}

/** Pure mapping from a Stripe event object to our normalized event. */
export function normalizeStripeEvent(event: any): NormalizedEvent {
  const object = event.data?.object ?? {};
  const base = { id: event.id as string, occurredAt: new Date((event.created ?? Math.floor(Date.now() / 1000)) * 1000) };
  switch (event.type) {
    case "checkout.session.completed":
      // Delayed methods complete the session as "unpaid" and report success later via async_payment_succeeded.
      if (object.payment_status !== "paid") return { ...base, type: "ignored" };
      return { ...base, type: "payment.succeeded", paymentRef: object.id, amountMinor: object.amount_total, currency: String(object.currency ?? "").toUpperCase() };
    case "checkout.session.async_payment_succeeded":
      return { ...base, type: "payment.succeeded", paymentRef: object.id, amountMinor: object.amount_total, currency: String(object.currency ?? "").toUpperCase() };
    case "checkout.session.async_payment_failed":
      return { ...base, type: "payment.failed", paymentRef: object.id };
    case "checkout.session.expired":
      return { ...base, type: "payment.canceled", paymentRef: object.id };
    case "refund.updated":
    case "refund.created":
    case "charge.refund.updated": {
      const status = object.status;
      if (status !== "succeeded" && status !== "failed" && status !== "canceled") return { ...base, type: "ignored" };
      return {
        ...base,
        type: status === "succeeded" ? "refund.succeeded" : "refund.failed",
        refundRef: object.id,
        refundId: object.metadata?.refundId,
        amountMinor: object.amount,
        currency: String(object.currency ?? "").toUpperCase()
      };
    }
    default:
      return { ...base, type: "ignored" };
  }
}
