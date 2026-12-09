/** Pure payment/ledger rules. No I/O, so they are unit-tested to a coverage gate. */

export const chargeKey = (paymentId: string) => `charge:${paymentId}`;
export const refundKey = (refundId: string) => `refund:${refundId}`;

/** How much may still be refunded, counting refunds that are in flight so two requests cannot over-refund. */
export function refundableMinor(p: { amountMinor: number; refundedMinor: number; refundReservedMinor: number }): number {
  return Math.max(0, p.amountMinor - p.refundedMinor - p.refundReservedMinor);
}

export type OrderPaymentStatus = "unpaid" | "paid" | "partially_refunded" | "refunded";

export function paymentStatusAfterRefund(amountMinor: number, refundedMinor: number): OrderPaymentStatus {
  return refundedMinor >= amountMinor ? "refunded" : refundedMinor > 0 ? "partially_refunded" : "paid";
}

export interface LocalPayment {
  id: string;
  providerRef: string | null;
  status: string;
  amountMinor: number;
  currency: string;
  refundedMinor: number;
  createdAt: Date;
}

export interface RemoteCharge {
  paymentRef: string;
  status: "succeeded" | "failed" | "canceled" | "pending";
  amountMinor: number;
  currency: string;
  refundedMinor: number;
}

export type IssueKind =
  | "missing_locally"
  | "missing_at_provider"
  | "status_mismatch"
  | "amount_mismatch"
  | "refund_mismatch"
  | "stale_created"
  | "ledger_mismatch"
  | "duplicate_charge"
  | "orphan_event";

/** Kinds a reconciliation run can both detect and clear on its own. The others stay open until a person resolves them. */
export const SELF_CLEARING: ReadonlySet<IssueKind> = new Set([
  "missing_locally",
  "missing_at_provider",
  "status_mismatch",
  "amount_mismatch",
  "refund_mismatch",
  "stale_created",
  "ledger_mismatch"
]);

export interface Finding {
  kind: IssueKind;
  paymentId?: string;
  providerRef?: string;
  expectedMinor?: number;
  actualMinor?: number;
  detail: string;
  /** The provider says paid and we do not: safe to repair by applying a synthetic payment.succeeded. */
  healable?: boolean;
}

export const fingerprint = (kind: IssueKind, ref: string) => `${kind}:${ref}`;

/** Compares one local payment with the provider's view of the same charge. Pure. */
export function compareOne(local: LocalPayment, remote: RemoteCharge): Finding[] {
  const out: Finding[] = [];
  const ref = remote.paymentRef;
  if (local.amountMinor !== remote.amountMinor || local.currency.toUpperCase() !== remote.currency.toUpperCase()) {
    out.push({
      kind: "amount_mismatch",
      paymentId: local.id,
      providerRef: ref,
      expectedMinor: local.amountMinor,
      actualMinor: remote.amountMinor,
      detail: `we expected ${local.amountMinor} ${local.currency}, provider has ${remote.amountMinor} ${remote.currency}`
    });
    return out; // statuses are meaningless while the amounts disagree
  }
  const localPaid = local.status === "succeeded";
  const remotePaid = remote.status === "succeeded";
  if (remotePaid && !localPaid) {
    out.push({ kind: "status_mismatch", paymentId: local.id, providerRef: ref, detail: `provider says paid, we say ${local.status}`, healable: true });
  } else if (!remotePaid && localPaid) {
    out.push({ kind: "status_mismatch", paymentId: local.id, providerRef: ref, detail: `we say paid, provider says ${remote.status}` });
  }
  if (remotePaid && localPaid && remote.refundedMinor !== local.refundedMinor) {
    out.push({
      kind: "refund_mismatch",
      paymentId: local.id,
      providerRef: ref,
      expectedMinor: local.refundedMinor,
      actualMinor: remote.refundedMinor,
      detail: `refunded: we ${local.refundedMinor}, provider ${remote.refundedMinor}`
    });
  }
  return out;
}

/** Charges the provider has that we have never heard of (only successful ones are money we must account for). */
export function missingLocally(remote: RemoteCharge): Finding | null {
  return remote.status === "succeeded"
    ? { kind: "missing_locally", providerRef: remote.paymentRef, actualMinor: remote.amountMinor, detail: `provider has a paid charge ${remote.paymentRef} we have no record of` }
    : null;
}

/** A payment we believe is paid that the provider's listing for the window does not contain. */
export function missingAtProvider(local: LocalPayment): Finding {
  return { kind: "missing_at_provider", paymentId: local.id, providerRef: local.providerRef ?? undefined, expectedMinor: local.amountMinor, detail: `we have a paid payment ${local.id} the provider does not list` };
}

export function staleCreated(local: LocalPayment, now: Date, maxAgeMs = 60 * 60 * 1000): Finding | null {
  return local.status === "created" && now.getTime() - local.createdAt.getTime() > maxAgeMs
    ? { kind: "stale_created", paymentId: local.id, detail: `payment ${local.id} never got a provider reference (crash during creation?)` }
    : null;
}

/** A succeeded payment's ledger must net to what was collected minus what was refunded. */
export function ledgerFinding(local: LocalPayment, ledgerNetMinor: number): Finding | null {
  const expected = local.amountMinor - local.refundedMinor;
  return ledgerNetMinor === expected
    ? null
    : { kind: "ledger_mismatch", paymentId: local.id, providerRef: local.providerRef ?? undefined, expectedMinor: expected, actualMinor: ledgerNetMinor, detail: `ledger nets ${ledgerNetMinor}, payment implies ${expected}` };
}

export interface RunSummary {
  startedAt: Date;
  issueCount: number;
  error: string | null;
  finishedAt: Date | null;
}

/**
 * Consecutive UTC days, ending today or yesterday, that had at least one completed run and whose runs all found zero
 * issues. This is the "matches 100% for N days" number.
 */
export function cleanStreakDays(runs: RunSummary[], now: Date = new Date()): number {
  const days = new Map<string, boolean>();
  for (const r of runs) {
    if (!r.finishedAt || r.error) continue;
    const day = r.startedAt.toISOString().slice(0, 10);
    days.set(day, (days.get(day) ?? true) && r.issueCount === 0);
  }
  let streak = 0;
  const cursor = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (!days.has(cursor.toISOString().slice(0, 10))) {
    cursor.setUTCDate(cursor.getUTCDate() - 1); // today's run may not have happened yet
  }
  for (;;) {
    const clean = days.get(cursor.toISOString().slice(0, 10));
    if (clean !== true) return streak;
    streak++;
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
}
