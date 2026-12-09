import {
  LocalPayment,
  RemoteCharge,
  chargeKey,
  cleanStreakDays,
  compareOne,
  fingerprint,
  ledgerFinding,
  missingAtProvider,
  missingLocally,
  paymentStatusAfterRefund,
  refundKey,
  refundableMinor,
  staleCreated
} from "./ledger";
import { parsePaymentsMode } from "./payments.service";

const local = (over: Partial<LocalPayment> = {}): LocalPayment => ({ id: "p1", providerRef: "cs_1", status: "succeeded", amountMinor: 1000, currency: "USD", refundedMinor: 0, createdAt: new Date("2026-12-01T00:00:00Z"), ...over });
const remote = (over: Partial<RemoteCharge> = {}): RemoteCharge => ({ paymentRef: "cs_1", status: "succeeded", amountMinor: 1000, currency: "USD", refundedMinor: 0, ...over });

describe("refund arithmetic", () => {
  it("counts in-flight refunds so concurrent requests cannot over-refund", () => {
    expect(refundableMinor({ amountMinor: 1000, refundedMinor: 300, refundReservedMinor: 200 })).toBe(500);
    expect(refundableMinor({ amountMinor: 1000, refundedMinor: 1000, refundReservedMinor: 0 })).toBe(0);
    expect(refundableMinor({ amountMinor: 1000, refundedMinor: 900, refundReservedMinor: 500 })).toBe(0);
  });

  it("derives the order's payment status", () => {
    expect(paymentStatusAfterRefund(1000, 0)).toBe("paid");
    expect(paymentStatusAfterRefund(1000, 1)).toBe("partially_refunded");
    expect(paymentStatusAfterRefund(1000, 1000)).toBe("refunded");
  });

  it("builds stable idempotency keys", () => {
    expect(chargeKey("a")).toBe("charge:a");
    expect(refundKey("b")).toBe("refund:b");
    expect(fingerprint("status_mismatch", "cs_1")).toBe("status_mismatch:cs_1");
  });
});

describe("reconciliation comparison", () => {
  it("finds nothing when both sides agree", () => {
    expect(compareOne(local(), remote())).toEqual([]);
    expect(compareOne(local({ currency: "usd" }), remote())).toEqual([]);
  });

  it("flags amount and currency disagreements and stops there", () => {
    const [f, ...rest] = compareOne(local(), remote({ amountMinor: 900, status: "pending" }));
    expect(f).toMatchObject({ kind: "amount_mismatch", expectedMinor: 1000, actualMinor: 900 });
    expect(rest).toEqual([]);
    expect(compareOne(local(), remote({ currency: "EUR" }))[0].kind).toBe("amount_mismatch");
  });

  it("marks only 'provider paid, we did not hear' as healable", () => {
    expect(compareOne(local({ status: "requires_action" }), remote())[0]).toMatchObject({ kind: "status_mismatch", healable: true });
    const paidHere = compareOne(local(), remote({ status: "canceled" }))[0];
    expect(paidHere).toMatchObject({ kind: "status_mismatch" });
    expect(paidHere.healable).toBeUndefined();
  });

  it("compares refunds only for paid charges", () => {
    expect(compareOne(local({ refundedMinor: 100 }), remote({ refundedMinor: 400 }))[0]).toMatchObject({ kind: "refund_mismatch", expectedMinor: 100, actualMinor: 400 });
    expect(compareOne(local({ status: "failed" }), remote({ status: "failed", refundedMinor: 5 }))).toEqual([]);
  });

  it("reports unknown paid charges, missing charges, stale creates and ledger drift", () => {
    expect(missingLocally(remote())).toMatchObject({ kind: "missing_locally", actualMinor: 1000 });
    expect(missingLocally(remote({ status: "pending" }))).toBeNull();
    expect(missingAtProvider(local())).toMatchObject({ kind: "missing_at_provider", expectedMinor: 1000 });
    expect(missingAtProvider(local({ providerRef: null })).providerRef).toBeUndefined();

    const now = new Date("2026-12-01T02:00:00Z");
    expect(staleCreated(local({ status: "created" }), now)).toMatchObject({ kind: "stale_created" });
    expect(staleCreated(local({ status: "created" }), new Date("2026-12-01T00:30:00Z"))).toBeNull();
    expect(staleCreated(local(), now)).toBeNull();

    expect(ledgerFinding(local({ refundedMinor: 200 }), 800)).toBeNull();
    expect(ledgerFinding(local({ refundedMinor: 200 }), 1000)).toMatchObject({ kind: "ledger_mismatch", expectedMinor: 800, actualMinor: 1000 });
    expect(ledgerFinding(local({ providerRef: null }), 0)?.providerRef).toBeUndefined();
  });
});

describe("cleanStreakDays", () => {
  const run = (iso: string, issueCount: number, extra: object = {}) => ({ startedAt: new Date(iso), issueCount, error: null, finishedAt: new Date(iso), ...extra });
  const now = new Date("2026-12-10T12:00:00Z");

  it("counts consecutive clean days up to today", () => {
    expect(cleanStreakDays([run("2026-12-10T02:50:00Z", 0), run("2026-12-09T02:50:00Z", 0), run("2026-12-08T02:50:00Z", 0)], now)).toBe(3);
  });

  it("starts from yesterday when today has not run yet, and is zero when nothing ran", () => {
    expect(cleanStreakDays([run("2026-12-09T02:50:00Z", 0)], now)).toBe(1);
    expect(cleanStreakDays([], now)).toBe(0);
    expect(cleanStreakDays([run("2026-12-05T02:50:00Z", 0)], now)).toBe(0);
  });

  it("breaks on an issue, a gap, an error or an unfinished run; any bad run that day taints it", () => {
    expect(cleanStreakDays([run("2026-12-10T02:50:00Z", 0), run("2026-12-09T02:50:00Z", 2), run("2026-12-08T02:50:00Z", 0)], now)).toBe(1);
    expect(cleanStreakDays([run("2026-12-10T02:50:00Z", 0), run("2026-12-08T02:50:00Z", 0)], now)).toBe(1);
    expect(cleanStreakDays([run("2026-12-10T02:50:00Z", 0, { error: "boom" })], now)).toBe(0);
    expect(cleanStreakDays([run("2026-12-10T02:50:00Z", 0, { finishedAt: null })], now)).toBe(0);
    expect(cleanStreakDays([run("2026-12-10T01:00:00Z", 0), run("2026-12-10T05:00:00Z", 1)], now)).toBe(0);
  });

  it("uses the real clock by default", () => {
    expect(cleanStreakDays([])).toBe(0);
  });
});

describe("parsePaymentsMode", () => {
  it("is off unless asked", () => {
    expect(parsePaymentsMode(undefined)).toBe("off");
    expect(parsePaymentsMode("nonsense")).toBe("off");
    expect(parsePaymentsMode(" Required ")).toBe("required");
    expect(parsePaymentsMode("optional")).toBe("optional");
  });
});
