import { base32Decode, base32Encode, generateSecret, hotp, otpauthUrl, totpAt, verifyTotp } from "./totp";

// RFC 6238 Appendix B: SHA1 secret "12345678901234567890".
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890"));

describe("totp", () => {
  it("round-trips base32", () => {
    const buf = Buffer.from([0, 1, 2, 250, 251, 252, 253]);
    expect(base32Decode(base32Encode(buf))).toEqual(buf);
    expect(() => base32Decode("not*base32")).toThrow();
  });

  it("matches the RFC 4226 HOTP test vectors", () => {
    const key = Buffer.from("12345678901234567890");
    expect(["755224", "287082", "359152", "969429", "338314"]).toEqual([0, 1, 2, 3, 4].map((c) => hotp(key, c)));
  });

  it("matches the RFC 6238 TOTP test vectors (6-digit tail)", () => {
    expect(totpAt(RFC_SECRET, 59_000, 8)).toBe("94287082");
    expect(totpAt(RFC_SECRET, 1_111_111_109_000, 8)).toBe("07081804");
    expect(totpAt(RFC_SECRET, 2_000_000_000_000, 8)).toBe("69279037");
  });

  it("generates 160-bit secrets", () => {
    expect(base32Decode(generateSecret())).toHaveLength(20);
    expect(generateSecret()).not.toBe(generateSecret());
  });

  describe("verifyTotp", () => {
    const now = 1_700_000_000_000;
    const code = totpAt(RFC_SECRET, now);

    it("accepts the current code and reports its step", () => {
      expect(verifyTotp(RFC_SECRET, code, { now })).toEqual({ ok: true, step: Math.floor(now / 30000) });
    });

    it("tolerates one step of drift but not two", () => {
      expect(verifyTotp(RFC_SECRET, code, { now: now + 30_000 }).ok).toBe(true);
      expect(verifyTotp(RFC_SECRET, code, { now: now - 30_000 }).ok).toBe(true);
      expect(verifyTotp(RFC_SECRET, code, { now: now + 90_000 }).ok).toBe(false);
    });

    it("rejects replay of an already used step", () => {
      const step = Math.floor(now / 30000);
      expect(verifyTotp(RFC_SECRET, code, { now, lastUsedStep: step }).ok).toBe(false);
      expect(verifyTotp(RFC_SECRET, code, { now, lastUsedStep: step - 1 }).ok).toBe(true);
    });

    it("rejects malformed input", () => {
      for (const bad of ["", "12345", "1234567", "abcdef", "12 34"]) {
        expect(verifyTotp(RFC_SECRET, bad, { now }).ok).toBe(false);
      }
      expect(verifyTotp(RFC_SECRET, `${code.slice(0, 3)} ${code.slice(3)}`, { now }).ok).toBe(true);
    });

    it("rejects a wrong code", () => {
      const wrong = code === "000000" ? "000001" : "000000";
      expect(verifyTotp(RFC_SECRET, wrong, { now }).ok).toBe(false);
    });
  });

  it("builds an otpauth url", () => {
    const url = otpauthUrl({ secret: "ABC", account: "a@b.c", issuer: "A Class Bistro" });
    expect(url.startsWith("otpauth://totp/A%20Class%20Bistro:a%40b.c?")).toBe(true);
    expect(url).toContain("secret=ABC");
  });
});
