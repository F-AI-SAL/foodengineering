export interface BackoffOptions {
  baseMs: number;
  capMs: number;
  /** Fraction of the delay randomised in both directions (0.2 = ±20%). Spreads retries of a failing provider. */
  jitter: number;
}

export const DEFAULT_BACKOFF: BackoffOptions = { baseMs: 30_000, capMs: 60 * 60 * 1000, jitter: 0.2 };

/** Delay before retry number `attempt` (1 = first retry): base * 2^(attempt-1), capped, jittered. Pure. */
export function retryDelayMs(attempt: number, options: BackoffOptions = DEFAULT_BACKOFF, random: () => number = Math.random): number {
  const exponent = Math.max(0, Math.min(attempt, 60) - 1);
  const raw = Math.min(options.capMs, options.baseMs * 2 ** exponent);
  const spread = raw * options.jitter;
  const jittered = raw - spread + random() * 2 * spread;
  return Math.max(0, Math.round(jittered));
}
