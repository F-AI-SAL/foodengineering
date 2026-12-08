import { CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Reflector } from "@nestjs/core";
import { timingSafeEqual } from "crypto";
import { IS_PUBLIC_KEY } from "../auth/public.decorator";
import { cookieNames, isSecureCookies, readCookie } from "../auth/session/cookie-config";

export const CSRF_PROTECTED_KEY = "csrfProtected";
/** Public routes that act on cookies (refresh, logout) must still prove the request came from our own pages. */
export const CsrfProtected = () => SetMetadata(CSRF_PROTECTED_KEY, true);

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const equal = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

/**
 * Double-submit CSRF protection for cookie-authenticated, state-changing requests.
 * Requests authenticated with an Authorization: Bearer header are not affected (browsers never attach that header
 * automatically), so legacy clients and server-to-server calls keep working.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  private readonly names;

  constructor(
    private readonly reflector: Reflector,
    config: ConfigService
  ) {
    this.names = cookieNames(isSecureCookies(config));
  }

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== "http") {
      return true;
    }
    const req = context.switchToHttp().getRequest<{ method: string; headers: Record<string, string | string[] | undefined> }>();
    if (SAFE_METHODS.has(req.method)) {
      return true;
    }

    const targets = [context.getHandler(), context.getClass()];
    const explicitlyProtected = this.reflector.getAllAndOverride<boolean>(CSRF_PROTECTED_KEY, targets) === true;
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets) === true;
    const bearer = typeof req.headers.authorization === "string" && req.headers.authorization.startsWith("Bearer ");
    const cookieAuthenticated = !bearer && readCookie(req, this.names.access) !== undefined;

    if (!explicitlyProtected && (isPublic || !cookieAuthenticated)) {
      return true;
    }

    const header = req.headers["x-csrf-token"];
    const cookie = readCookie(req, this.names.csrf);
    if (typeof header !== "string" || !cookie || !equal(header, cookie)) {
      throw new ForbiddenException("CSRF token missing or invalid.");
    }
    return true;
  }
}
