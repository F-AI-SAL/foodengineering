import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createCipheriv, createDecipheriv, randomBytes } from "crypto";

/** AES-256-GCM encryption for TOTP secrets at rest. Key: MFA_ENCRYPTION_KEY (base64, 32 bytes). */
@Injectable()
export class MfaCrypto {
  constructor(private readonly config: ConfigService) {}

  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key(), iv);
    const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return ["v1", iv, ciphertext, tag].map((part) => (typeof part === "string" ? part : part.toString("base64url"))).join(".");
  }

  decrypt(blob: string): string {
    const [version, iv, ciphertext, tag] = blob.split(".");
    if (version !== "v1" || !iv || !ciphertext || !tag) {
      throw new Error("Unsupported MFA secret format");
    }
    const decipher = createDecipheriv("aes-256-gcm", this.key(), Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
  }

  private key(): Buffer {
    const raw = this.config.get<string>("MFA_ENCRYPTION_KEY");
    const key = raw ? Buffer.from(raw, "base64") : undefined;
    if (!key || key.length !== 32) {
      throw new ServiceUnavailableException("MFA is not configured on this server.");
    }
    return key;
  }
}
