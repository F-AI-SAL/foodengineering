import { randomUUID } from "crypto";
import {
  CheckoutRequest,
  CheckoutResult,
  InvalidWebhookError,
  NormalizedEvent,
  PaymentProvider,
  ProviderCharge,
  RefundRequest
} from "../payment-provider";
import { computeSignature, verifySignature } from "./stripe-signature";

export const FAKE_WEBHOOK_SECRET = "fake-webhook-secret";

/**
 * In-memory provider for tests and local development (refused in production). It uses the same signature scheme as the
 * Stripe adapter, so the whole webhook path (raw body, signature, replay window) is exercised end to end.
 */
export class FakeProvider implements PaymentProvider {
  readonly name = "fake";
  static charges = new Map<string, ProviderCharge>();
  static checkouts: CheckoutRequest[] = [];
  static refunds: RefundRequest[] = [];
  static failCreate: string | null = null;
  static failRefund: string | null = null;
  /** Idempotency: the same payment id returns the same checkout. */
  private static byPayment = new Map<string, CheckoutResult>();
  private static refundByKey = new Map<string, string>();

  static reset() {
    FakeProvider.charges.clear();
    FakeProvider.checkouts.length = 0;
    FakeProvider.refunds.length = 0;
    FakeProvider.byPayment.clear();
    FakeProvider.refundByKey.clear();
    FakeProvider.failCreate = null;
    FakeProvider.failRefund = null;
  }

  async createCheckout(request: CheckoutRequest): Promise<CheckoutResult> {
    if (FakeProvider.failCreate) throw new Error(FakeProvider.failCreate);
    const existing = FakeProvider.byPayment.get(request.paymentId);
    if (existing) return existing;
    FakeProvider.checkouts.push(request);
    const providerRef = `fake_cs_${randomUUID().slice(0, 12)}`;
    const result = { providerRef, checkoutUrl: `https://pay.fake.test/${providerRef}`, expiresAt: new Date(Date.now() + 30 * 60_000) };
    FakeProvider.byPayment.set(request.paymentId, result);
    FakeProvider.charges.set(providerRef, {
      paymentRef: providerRef,
      status: "pending",
      amountMinor: request.amountMinor,
      currency: request.currency,
      refundedMinor: 0,
      createdAt: new Date()
    });
    return result;
  }

  verifyWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): NormalizedEvent {
    const header = headers["fake-signature"];
    verifySignature(FAKE_WEBHOOK_SECRET, typeof header === "string" ? header : undefined, rawBody);
    let body: any;
    try {
      body = JSON.parse(rawBody.toString("utf8"));
    } catch {
      throw new InvalidWebhookError("body is not JSON");
    }
    if (typeof body?.id !== "string" || typeof body?.type !== "string") throw new InvalidWebhookError("missing id or type");
    return {
      id: body.id,
      type: body.type,
      paymentRef: body.paymentRef,
      amountMinor: body.amountMinor,
      currency: body.currency,
      refundRef: body.refundRef,
      refundId: body.refundId,
      occurredAt: new Date(body.occurredAt ?? Date.now())
    };
  }

  async refund(request: RefundRequest) {
    if (FakeProvider.failRefund) throw new Error(FakeProvider.failRefund);
    const known = FakeProvider.refundByKey.get(request.refundId);
    if (known) return { providerRef: known, status: "pending" as const };
    FakeProvider.refunds.push(request);
    const providerRef = `fake_re_${randomUUID().slice(0, 12)}`;
    FakeProvider.refundByKey.set(request.refundId, providerRef);
    return { providerRef, status: "pending" as const };
  }

  async listCharges(from: Date, to: Date): Promise<ProviderCharge[]> {
    return [...FakeProvider.charges.values()].filter((c) => c.createdAt >= from && c.createdAt < to);
  }

  /** Test helper: a signed webhook request body + header exactly as the provider would send it. */
  static signedWebhook(event: Record<string, unknown>, nowMs = Date.now()): { body: string; header: string } {
    const body = JSON.stringify(event);
    const t = Math.floor(nowMs / 1000);
    return { body, header: `t=${t},v1=${computeSignature(FAKE_WEBHOOK_SECRET, t, body)}` };
  }
}
