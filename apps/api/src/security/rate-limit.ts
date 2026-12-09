import { ExecutionContext, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { SkipThrottle, Throttle, ThrottlerGuard, ThrottlerModuleOptions } from "@nestjs/throttler";

const intFromEnv = (name: string, fallback: number) => {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const isLoginRequest = (context: ExecutionContext) => {
  if (context.getType() !== "http") {
    return false;
  }
  const req = context.switchToHttp().getRequest<{ method: string; path?: string; url: string }>();
  const path = (req.path ?? req.url).split("?")[0].replace(/\/+$/, "");
  return req.method === "POST" && /^(\/v1)?\/auth\/login$/.test(path);
};

/** Limits are read from the environment at request time so they can be tuned (and tested) without code changes. */
export const rateLimitOptions = (config: ConfigService): ThrottlerModuleOptions => ({
  throttlers: [
    { name: "default", ttl: 60_000, limit: () => intFromEnv("RATE_LIMIT_DEFAULT_PER_MIN", 300) },
    {
      // Per-account brute-force limit, independent of source IP (distributed guessing against one account).
      name: "login-account",
      ttl: 15 * 60_000,
      limit: () => intFromEnv("RATE_LIMIT_LOGIN_PER_ACCOUNT", 20),
      skipIf: (context) => !isLoginRequest(context),
      getTracker: (req) => `acct:${String(req.body?.email ?? "").toLowerCase().slice(0, 254)}`
    }
  ],
  errorMessage: config.get<string>("RATE_LIMIT_MESSAGE") ?? "Too many requests. Please slow down and try again shortly."
});

/** Tight per-IP limit for credential, token and reset endpoints. */
export const AuthRateLimit = () =>
  Throttle({ default: { limit: () => intFromEnv("RATE_LIMIT_AUTH_PER_MIN", 10), ttl: 60_000 } });

/** Moderate per-IP limit for unauthenticated write endpoints (orders, reservations). */
export const PublicWriteRateLimit = () =>
  Throttle({ default: { limit: () => intFromEnv("RATE_LIMIT_PUBLIC_WRITE_PER_MIN", 30), ttl: 60_000 } });

export const NoRateLimit = SkipThrottle;

/** HTTP only: WebSocket handlers are not rate limited by this guard. */
@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== "http") {
      return true;
    }
    return super.canActivate(context);
  }
}
