import { DEFAULT_BACKOFF, retryDelayMs } from "./backoff";

describe("retryDelayMs", () => {
  const mid = () => 0.5; // no jitter offset

  it("doubles from the base and caps", () => {
    expect(retryDelayMs(1, DEFAULT_BACKOFF, mid)).toBe(30_000);
    expect(retryDelayMs(2, DEFAULT_BACKOFF, mid)).toBe(60_000);
    expect(retryDelayMs(3, DEFAULT_BACKOFF, mid)).toBe(120_000);
    expect(retryDelayMs(30, DEFAULT_BACKOFF, mid)).toBe(DEFAULT_BACKOFF.capMs);
  });

  it("jitters within ±20% and never goes negative", () => {
    expect(retryDelayMs(1, DEFAULT_BACKOFF, () => 0)).toBe(24_000);
    expect(retryDelayMs(1, DEFAULT_BACKOFF, () => 1)).toBe(36_000);
    expect(retryDelayMs(0, DEFAULT_BACKOFF, mid)).toBe(30_000);
    expect(retryDelayMs(-5, { baseMs: 0, capMs: 0, jitter: 0.5 }, () => 0)).toBe(0);
  });

  it("does not overflow for huge attempt counts", () => {
    expect(retryDelayMs(10_000, DEFAULT_BACKOFF, mid)).toBe(DEFAULT_BACKOFF.capMs);
  });

  it("uses the default options and Math.random when none are given", () => {
    const d = retryDelayMs(1);
    expect(d).toBeGreaterThanOrEqual(24_000);
    expect(d).toBeLessThanOrEqual(36_000);
    expect(retryDelayMs(2, undefined, () => 0.5)).toBe(60_000);
  });
});
