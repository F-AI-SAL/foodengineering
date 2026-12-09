import { BadRequestException, ConflictException, Injectable, UnauthorizedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash, randomInt } from "crypto";
import { UserRole } from "../../common/enums/user-role.enum";
import { PrismaService } from "../../prisma/prisma.service";
import { MfaCrypto } from "./mfa-crypto";
import { generateSecret, otpauthUrl, verifyTotp } from "./totp";

const STAFF_ROLES = new Set<string>([UserRole.OWNER, UserRole.ADMIN, UserRole.MANAGER, UserRole.SUPPORT]);
const RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const RECOVERY_CODE_COUNT = 10;

const hashRecoveryCode = (code: string) => createHash("sha256").update(code.replace(/[\s-]/g, "").toUpperCase()).digest("hex");

const newRecoveryCode = () => {
  const chars = Array.from({ length: 10 }, () => RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)]).join("");
  return `${chars.slice(0, 5)}-${chars.slice(5)}`;
};

@Injectable()
export class MfaService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: MfaCrypto,
    private readonly config: ConfigService
  ) {}

  isStaff(role: string): boolean {
    return STAFF_ROLES.has(role);
  }

  /** MFA is mandatory for staff once MFA_ENFORCE_FROM (ISO date) has passed. Unset means not yet enforced. */
  isEnforced(now = new Date()): boolean {
    const from = this.config.get<string>("MFA_ENFORCE_FROM");
    if (!from) {
      return false;
    }
    const date = new Date(from);
    return !Number.isNaN(date.getTime()) && now >= date;
  }

  async isEnrolled(userId: string): Promise<boolean> {
    const credential = await this.prisma.mfaCredential.findUnique({ where: { userId } });
    return credential?.confirmedAt != null;
  }

  async startEnrollment(user: { id: string; email: string }) {
    if (await this.isEnrolled(user.id)) {
      throw new ConflictException("MFA is already enabled for this account.");
    }
    const secret = generateSecret();
    const secretEnc = this.crypto.encrypt(secret);
    await this.prisma.mfaCredential.upsert({
      where: { userId: user.id },
      create: { userId: user.id, secretEnc },
      update: { secretEnc, confirmedAt: null, lastUsedStep: null }
    });
    const issuer = this.config.get<string>("MFA_ISSUER") ?? "A Class Bistro";
    return { secret, otpauthUrl: otpauthUrl({ secret, account: user.email, issuer }) };
  }

  /** Confirms enrollment with a first valid code and returns one-time recovery codes. */
  async confirmEnrollment(userId: string, code: string): Promise<{ recoveryCodes: string[] }> {
    const credential = await this.prisma.mfaCredential.findUnique({ where: { userId } });
    if (!credential) {
      throw new BadRequestException("Start MFA enrollment first.");
    }
    if (credential.confirmedAt) {
      throw new ConflictException("MFA is already enabled for this account.");
    }
    const result = verifyTotp(this.crypto.decrypt(credential.secretEnc), code);
    if (!result.ok) {
      throw new UnauthorizedException("Invalid authentication code.");
    }
    const recoveryCodes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);
    await this.prisma.$transaction([
      this.prisma.mfaCredential.update({ where: { userId }, data: { confirmedAt: new Date(), lastUsedStep: result.step } }),
      this.prisma.mfaRecoveryCode.deleteMany({ where: { userId } }),
      this.prisma.mfaRecoveryCode.createMany({ data: recoveryCodes.map((c) => ({ userId, codeHash: hashRecoveryCode(c) })) })
    ]);
    return { recoveryCodes };
  }

  /** Accepts a TOTP code (once per time step) or an unused recovery code. */
  async verifyLogin(userId: string, code: string): Promise<boolean> {
    const credential = await this.prisma.mfaCredential.findUnique({ where: { userId } });
    if (!credential?.confirmedAt) {
      return false;
    }
    if (/^\s*\d{3}\s?\d{3}\s*$/.test(code)) {
      const result = verifyTotp(this.crypto.decrypt(credential.secretEnc), code, { lastUsedStep: credential.lastUsedStep });
      if (!result.ok || result.step === undefined) {
        return false;
      }
      // Conditional update: two concurrent requests with the same code cannot both succeed.
      const claimed = await this.prisma.mfaCredential.updateMany({
        where: { userId, OR: [{ lastUsedStep: null }, { lastUsedStep: { lt: result.step } }] },
        data: { lastUsedStep: result.step }
      });
      return claimed.count === 1;
    }
    const used = await this.prisma.mfaRecoveryCode.updateMany({
      where: { userId, codeHash: hashRecoveryCode(code), usedAt: null },
      data: { usedAt: new Date() }
    });
    return used.count === 1;
  }
}
