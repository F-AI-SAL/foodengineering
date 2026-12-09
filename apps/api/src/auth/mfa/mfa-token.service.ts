import { Inject, Injectable, UnauthorizedException } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";

export const MFA_JWT = Symbol("MFA_JWT");

export type MfaTokenType = "mfa" | "mfa-enroll";

/**
 * Short-lived proof that the password step succeeded. Signed with a key derived from (not equal to) JWT_SECRET,
 * so no other service that trusts JWT_SECRET (e.g. realtime) can mistake it for an access token.
 */
@Injectable()
export class MfaTokenService {
  constructor(@Inject(MFA_JWT) private readonly jwt: JwtService) {}

  sign(userId: string, typ: MfaTokenType) {
    return this.jwt.signAsync({ sub: userId, typ }, { expiresIn: 300 });
  }

  async verify(token: string, expected: MfaTokenType): Promise<string> {
    try {
      const payload = await this.jwt.verifyAsync<{ sub: string; typ: string }>(token);
      if (payload.typ === expected && payload.sub) {
        return payload.sub;
      }
    } catch {
      // fall through
    }
    throw new UnauthorizedException("Sign-in step expired. Please sign in again.");
  }
}
