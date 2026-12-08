import { ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { randomBytes } from "crypto";
import { MfaCrypto } from "./mfa-crypto";

const crypto = (key?: string) => new MfaCrypto({ get: () => key } as unknown as ConfigService);

describe("MfaCrypto", () => {
  const key = randomBytes(32).toString("base64");

  it("round-trips and never stores plaintext", () => {
    const c = crypto(key);
    const blob = c.encrypt("JBSWY3DPEHPK3PXP");
    expect(blob.startsWith("v1.")).toBe(true);
    expect(blob).not.toContain("JBSWY3DPEHPK3PXP");
    expect(c.decrypt(blob)).toBe("JBSWY3DPEHPK3PXP");
  });

  it("uses a fresh IV each time", () => {
    const c = crypto(key);
    expect(c.encrypt("x")).not.toBe(c.encrypt("x"));
  });

  it("detects tampering and wrong keys", () => {
    const blob = crypto(key).encrypt("secret");
    const parts = blob.split(".");
    parts[2] = Buffer.from("tampered").toString("base64url");
    expect(() => crypto(key).decrypt(parts.join("."))).toThrow();
    expect(() => crypto(randomBytes(32).toString("base64")).decrypt(blob)).toThrow();
  });

  it("rejects unknown formats", () => {
    expect(() => crypto(key).decrypt("v2.a.b.c")).toThrow();
  });

  it("refuses to run without a valid 32-byte key", () => {
    expect(() => crypto(undefined).encrypt("x")).toThrow(ServiceUnavailableException);
    expect(() => crypto(Buffer.alloc(16).toString("base64")).encrypt("x")).toThrow(ServiceUnavailableException);
  });
});
