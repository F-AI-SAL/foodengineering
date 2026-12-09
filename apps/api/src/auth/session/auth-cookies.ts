import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { randomBytes } from "crypto";
import type { CookieOptions, Request, Response } from "express";
import { CookieNames, cookieNames, isSecureCookies, readCookie } from "./cookie-config";

@Injectable()
export class AuthCookies {
  readonly names: CookieNames;
  private readonly secure: boolean;

  constructor(config: ConfigService) {
    this.secure = isSecureCookies(config);
    this.names = cookieNames(this.secure);
  }

  readRefresh(req: Request): string | undefined {
    return readCookie(req, this.names.refresh);
  }

  set(res: Response, tokens: { access: string; refresh: string; accessMaxAgeMs: number; refreshMaxAgeMs: number }): string {
    const base: CookieOptions = { secure: this.secure, sameSite: "lax", path: "/" };
    const csrf = randomBytes(32).toString("base64url");
    res.cookie(this.names.access, tokens.access, { ...base, httpOnly: true, maxAge: tokens.accessMaxAgeMs });
    res.cookie(this.names.refresh, tokens.refresh, { ...base, httpOnly: true, maxAge: tokens.refreshMaxAgeMs });
    // Readable by the web app so it can echo the value in the x-csrf-token header (double submit).
    res.cookie(this.names.csrf, csrf, { ...base, httpOnly: false, maxAge: tokens.refreshMaxAgeMs });
    return csrf;
  }

  clear(res: Response) {
    const base: CookieOptions = { secure: this.secure, sameSite: "lax", path: "/" };
    for (const name of Object.values(this.names)) {
      res.clearCookie(name, base);
    }
  }
}
