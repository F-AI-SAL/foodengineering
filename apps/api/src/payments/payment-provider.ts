export type NormalizedEventType = "payment.succeeded" | "payment.failed" | "payment.canceled" | "refund.succeeded" | "refund.failed" | "ignored";

/** A provider webhook reduced to what the ledger cares about. Everything provider-specific stays in the adapter. */
export interface NormalizedEvent {
  /** Provider's event id: the dedupe key of the webhook inbox. */
  id: string;
  type: NormalizedEventType;
  /** Provider reference of the payment (checkout session / intent). */
  paymentRef?: string;
  amountMinor?: number;
  currency?: string;
  /** Provider reference of the refund, for refund.* events. */
  refundRef?: string;
  /** Our own refund id when the provider echoes it back (metadata). */
  refundId?: string;
  occurredAt: Date;
}

export interface CheckoutRequest {
  /** Our Payment id. Also the provider-side idempotency key, so a retried create cannot make two checkouts. */
  paymentId: string;
  orderId: string;
  amountMinor: number;
  currency: string;
  description: string;
  successUrl: string;
  cancelUrl: string;
}

export interface CheckoutResult {
  providerRef: string;
  checkoutUrl: string;
  expiresAt?: Date;
}

export interface RefundRequest {
  /** Our Refund id; used as the provider idempotency key. */
  refundId: string;
  paymentRef: string;
  amountMinor: number;
  reason?: string;
}

export interface ProviderCharge {
  paymentRef: string;
  status: "succeeded" | "failed" | "canceled" | "pending";
  amountMinor: number;
  currency: string;
  refundedMinor: number;
  createdAt: Date;
}

export class InvalidWebhookError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidWebhookError";
  }
}

export interface PaymentProvider {
  readonly name: string;
  createCheckout(request: CheckoutRequest): Promise<CheckoutResult>;
  /** Throws InvalidWebhookError unless the signature (and timestamp) are valid for exactly these bytes. */
  verifyWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): NormalizedEvent;
  refund(request: RefundRequest): Promise<{ providerRef: string; status: "pending" | "succeeded" | "failed" }>;
  /** Everything the provider knows about charges created in [from, to): the other side of reconciliation. */
  listCharges(from: Date, to: Date): Promise<ProviderCharge[]>;
}
