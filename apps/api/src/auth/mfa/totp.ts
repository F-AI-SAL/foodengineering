import { createHmac, randomBytes, timingSafeEqual } from "crypto";

/** RFC 6238 TOTP (HMAC-SHA1, 30 s step, 6 digits) using only node:crypto. */
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(input: string): Buffer {
  const clean = input.replace(/=+$/g, "").replace(/\s+/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of clean) {
    const index = ALPHABET.indexOf(char);
    if (index === -1) {
      throw new Error("Invalid base32 character");
    }
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateSecret(bytes = 20): string {
  return base32Encode(randomBytes(bytes));
}

export const STEP_SECONDS = 30;

export function stepAt(timeMs: number): number {
  return Math.floor(timeMs / 1000 / STEP_SECONDS);
}

export function hotp(key: Buffer, counter: number, digits = 6): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac("sha1", key).update(message).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binary % 10 ** digits).padStart(digits, "0");
}

export function totpAt(secret: string, timeMs: number, digits = 6): string {
  return hotp(base32Decode(secret), stepAt(timeMs), digits);
}

export interface VerifyOptions {
  now?: number;
  /** Accept codes from this many steps before/after the current one (clock drift). */
  window?: number;
  /** Highest step already consumed; steps at or below it are rejected (replay protection). */
  lastUsedStep?: number | null;
}

export function verifyTotp(secret: string, code: string, options: VerifyOptions = {}): { ok: boolean; step?: number } {
  const candidate = code.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(candidate)) {
    return { ok: false };
  }
  const key = base32Decode(secret);
  const current = stepAt(options.now ?? Date.now());
  const window = options.window ?? 1;
  const given = Buffer.from(candidate);
  let match: number | undefined;
  for (let offset = -window; offset <= window; offset += 1) {
    const step = current + offset;
    if (options.lastUsedStep != null && step <= options.lastUsedStep) {
      continue;
    }
    const expected = Buffer.from(hotp(key, step));
    // Evaluate every candidate step (no early exit) to keep timing independent of which one matched.
    if (timingSafeEqual(expected, given) && match === undefined) {
      match = step;
    }
  }
  return match === undefined ? { ok: false } : { ok: true, step: match };
}

export function otpauthUrl(params: { secret: string; account: string; issuer: string }): string {
  const label = `${encodeURIComponent(params.issuer)}:${encodeURIComponent(params.account)}`;
  const query = new URLSearchParams({ secret: params.secret, issuer: params.issuer, algorithm: "SHA1", digits: "6", period: "30" });
  return `otpauth://totp/${label}?${query.toString()}`;
}
