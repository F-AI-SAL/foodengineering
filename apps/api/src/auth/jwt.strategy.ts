import { Injectable, UnauthorizedException } from "@nestjs/common";
import { PassportStrategy } from "@nestjs/passport";
import { ExtractJwt, Strategy } from "passport-jwt";
import { ConfigService } from "@nestjs/config";
import { requireJwtSecret } from "./require-jwt-secret";
import { cookieNames, isSecureCookies, readCookie } from "./session/cookie-config";

export interface JwtPayload {
  sub: string;
  email: string;
  role: string;
  /** Session id (cookie sessions only). */
  sid?: string;
  /** Token type. Tokens without it are legacy access tokens. */
  typ?: string;
  mfa?: boolean;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(config: ConfigService) {
    const accessCookie = cookieNames(isSecureCookies(config)).access;
    super({
      // Authorization header first (legacy clients, server-to-server), then the httpOnly session cookie.
      jwtFromRequest: ExtractJwt.fromExtractors([
        ExtractJwt.fromAuthHeaderAsBearerToken(),
        (req: { headers?: { cookie?: string } }) => readCookie(req, accessCookie) ?? null
      ]),
      ignoreExpiration: false,
      secretOrKey: requireJwtSecret(config)
    });
  }

  validate(payload: JwtPayload) {
    if (payload.typ !== undefined && payload.typ !== "access") {
      throw new UnauthorizedException();
    }
    return payload;
  }
}
