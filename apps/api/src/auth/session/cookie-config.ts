import { ConfigService } from "@nestjs/config";

export interface CookieNames {
  access: string;
  refresh: string;
  csrf: string;
}

/** Secure mode (production/HTTPS) uses the __Host- prefix: Secure, Path=/, no Domain, so cookies cannot be shadowed by subdomains. */
export function isSecureCookies(config: ConfigService): boolean {
  const explicit = config.get<string>("COOKIE_SECURE");
  if (explicit !== undefined && explicit !== "") {
    return explicit === "true";
  }
  return (config.get<string>("NODE_ENV") ?? process.env.NODE_ENV) === "production";
}

export function cookieNames(secure: boolean): CookieNames {
  const prefix = secure ? "__Host-" : "";
  return { access: `${prefix}fe_access`, refresh: `${prefix}fe_refresh`, csrf: `${prefix}fe_csrf` };
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) {
    return result;
  }
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) {
      continue;
    }
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name && !(name in result)) {
      try {
        result[name] = decodeURIComponent(value);
      } catch {
        result[name] = value;
      }
    }
  }
  return result;
}

export function readCookie(req: { headers?: { cookie?: string } }, name: string): string | undefined {
  return parseCookies(req.headers?.cookie)[name];
}
