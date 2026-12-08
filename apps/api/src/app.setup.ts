import { INestApplication, VERSION_NEUTRAL, VersioningType } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import helmet from "helmet";
import { createValidationPipe } from "./common/validation-pipe.factory";
import { originLock } from "./security/origin-lock";

/** "1" -> trust one proxy hop; "false"/"0" -> none; "true" -> all (unsafe); anything else is passed to express as-is. */
export function parseTrustProxy(raw: string | undefined): boolean | number | string {
  const value = (raw ?? "1").trim();
  if (value === "true") return true;
  if (value === "false" || value === "0") return false;
  return /^\d+$/.test(value) ? Number(value) : value;
}

/** Everything that must behave identically in production and in tests. */
export function configureApp(app: INestApplication, config: ConfigService) {
  const express = app.getHttpAdapter().getInstance();
  // Needed so req.ip (rate limiting) is the client, not the platform proxy.
  express.set("trust proxy", parseTrustProxy(config.get<string>("TRUST_PROXY")));

  const originSecret = config.get<string>("ORIGIN_SHARED_SECRET");
  if (originSecret && originSecret.trim()) {
    app.use(originLock(originSecret));
  }

  app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: VERSION_NEUTRAL });
  app.useGlobalPipes(createValidationPipe());
}
