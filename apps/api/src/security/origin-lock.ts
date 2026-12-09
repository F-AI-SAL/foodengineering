import { timingSafeEqual } from "crypto";
import type { NextFunction, Request, Response } from "express";

export const ORIGIN_SECRET_HEADER = "x-origin-secret";

/**
 * When ORIGIN_SHARED_SECRET is set, only requests carrying it (added by the edge/CDN) are served, so the
 * origin cannot be reached around the WAF and rate limits. Health endpoints stay open for platform probes.
 */
export function originLock(secret: string) {
  const expected = Buffer.from(secret);
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.path === "/health" || req.path.startsWith("/health/")) {
      return next();
    }
    const provided = Buffer.from(String(req.headers[ORIGIN_SECRET_HEADER] ?? ""));
    if (provided.length === expected.length && timingSafeEqual(provided, expected)) {
      return next();
    }
    res.status(403).json({ statusCode: 403, message: "Forbidden" });
  };
}
