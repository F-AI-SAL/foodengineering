import { isInRollout, rolloutBucket } from "./rollout";

describe("rollout", () => {
  it("is deterministic and within [0, 99]", () => {
    const a = rolloutBucket("orders.public_enabled", "user-1");
    expect(a).toBe(rolloutBucket("orders.public_enabled", "user-1"));
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(100);
  });

  it("buckets differ by flag key", () => {
    const buckets = new Set(["a", "b", "c", "d", "e", "f"].map((k) => rolloutBucket(k, "user-1")));
    expect(buckets.size).toBeGreaterThan(1);
  });

  it("100 includes everyone, including anonymous", () => {
    expect(isInRollout("k", undefined, 100)).toBe(true);
  });

  it("0 includes nobody", () => {
    expect(isInRollout("k", "user-1", 0)).toBe(false);
  });

  it("partial rollout fails closed without a subject", () => {
    expect(isInRollout("k", undefined, 50)).toBe(false);
  });

  it("partial rollout approximates the requested percentage", () => {
    const included = Array.from({ length: 5000 }, (_, i) => isInRollout("k", `user-${i}`, 30)).filter(Boolean).length;
    expect(included / 5000).toBeGreaterThan(0.26);
    expect(included / 5000).toBeLessThan(0.34);
  });
});
