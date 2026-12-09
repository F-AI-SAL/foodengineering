import { InvalidWebhookError } from "../payment-provider";
import { computeSignature, parseSignatureHeader, verifySignature } from "./stripe-signature";

describe("webhook signatures", () => {
  const secret = "whsec_test";
  const body = Buffer.from('{"id":"evt_1","type":"x"}');
  const now = 1_800_000_000_000;
  const t = now / 1000;
  const header = (sig = computeSignature(secret, t, body), ts = t) => `t=${ts},v1=${sig}`;

  it("accepts a correct signature over the exact bytes", () => {
    expect(() => verifySignature(secret, header(), body, now)).not.toThrow();
  });

  it("rejects a tampered body, a wrong secret and a forged signature", () => {
    expect(() => verifySignature(secret, header(), Buffer.from('{"id":"evt_1","type":"y"}'), now)).toThrow(InvalidWebhookError);
    expect(() => verifySignature("other", header(), body, now)).toThrow("signature mismatch");
    expect(() => verifySignature(secret, header("00".repeat(32)), body, now)).toThrow("signature mismatch");
    expect(() => verifySignature(secret, header("abcd"), body, now)).toThrow("signature mismatch");
  });

  it("rejects replays outside the tolerance window, in both directions", () => {
    expect(() => verifySignature(secret, header(), body, now + 301_000)).toThrow("tolerance");
    expect(() => verifySignature(secret, header(), body, now - 301_000)).toThrow("tolerance");
    expect(() => verifySignature(secret, header(), body, now + 299_000)).not.toThrow();
    expect(() => verifySignature(secret, header(), body, now + 1_000_000, 2_000)).not.toThrow();
  });

  it("accepts any one valid signature (secret rotation)", () => {
    const rotating = `t=${t},v1=${"11".repeat(32)},v1=${computeSignature(secret, t, body)}`;
    expect(() => verifySignature(secret, rotating, body, now)).not.toThrow();
  });

  it("rejects missing or malformed input", () => {
    expect(() => verifySignature(secret, undefined, body, now)).toThrow("missing signature header");
    expect(() => verifySignature("", header(), body, now)).toThrow("not configured");
    expect(() => verifySignature(secret, "garbage", body, now)).toThrow("malformed");
    expect(() => verifySignature(secret, `t=abc,v1=${"00".repeat(32)}`, body, now)).toThrow("malformed");
    expect(() => verifySignature(secret, `t=${t}`, body, now)).toThrow("malformed");
    expect(parseSignatureHeader(`t=5, v1=aa, v0=bb`)).toEqual({ timestamp: 5, signatures: ["aa"] });
  });

  it("uses the real clock by default", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    expect(() => verifySignature(secret, `t=${nowSec},v1=${computeSignature(secret, nowSec, body)}`, body)).not.toThrow();
  });
});
