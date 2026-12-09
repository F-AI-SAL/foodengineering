import { createHmac, timingSafeEqual } from "crypto";
import { InvalidWebhookError } from "../payment-provider";

export const DEFAULT_TOLERANCE_SECONDS = 300;

/** Parses `t=<unix>,v1=<hex>[,v1=<hex>...]`. */
export function parseSignatureHeader(header: string): { timestamp: number; signatures: string[] } {
  let timestamp = NaN;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [key, value] = part.trim().split("=");
    if (key === "t") timestamp = Number(value);
    else if (key === "v1" && value) signatures.push(value);
  }
  if (!Number.isFinite(timestamp) || signatures.length === 0) {
    throw new InvalidWebhookError("malformed signature header");
  }
  return { timestamp, signatures };
}

export function computeSignature(secret: string, timestamp: number, rawBody: Buffer | string): string {
  return createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest("hex");
}

/**
 * Verifies the HMAC over the exact raw bytes and rejects stale timestamps (replay window).
 * Any valid v1 signature is enough (the provider sends several while a secret is being rotated).
 */
export function verifySignature(
  secret: string,
  header: string | undefined,
  rawBody: Buffer,
  nowMs: number = Date.now(),
  toleranceSeconds: number = DEFAULT_TOLERANCE_SECONDS
): void {
  if (!secret) throw new InvalidWebhookError("webhook secret is not configured");
  if (!header) throw new InvalidWebhookError("missing signature header");
  const { timestamp, signatures } = parseSignatureHeader(header);
  if (Math.abs(nowMs / 1000 - timestamp) > toleranceSeconds) {
    throw new InvalidWebhookError("timestamp outside the tolerance window");
  }
  const expected = Buffer.from(computeSignature(secret, timestamp, rawBody), "hex");
  const ok = signatures.some((candidate) => {
    const given = Buffer.from(candidate, "hex");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!ok) throw new InvalidWebhookError("signature mismatch");
}
