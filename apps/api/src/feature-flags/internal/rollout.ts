import { createHash } from "crypto";

/** Deterministic bucket in [0, 99] for a (flag, subject) pair. Stable across processes and restarts. */
export function rolloutBucket(flagKey: string, subjectId: string): number {
  const digest = createHash("sha256").update(`${flagKey}:${subjectId}`).digest();
  return digest.readUInt32BE(0) % 100;
}

/**
 * 100 => everyone, 0 => nobody. A partial rollout needs a subject to bucket on;
 * without one we fail closed (not in rollout).
 */
export function isInRollout(flagKey: string, subjectId: string | undefined, percent: number): boolean {
  if (percent >= 100) {
    return true;
  }
  if (percent <= 0 || !subjectId) {
    return false;
  }
  return rolloutBucket(flagKey, subjectId) < percent;
}
