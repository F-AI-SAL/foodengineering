import { ConfigService } from "@nestjs/config";
import { cookieNames, isSecureCookies, parseCookies, readCookie } from "./cookie-config";

const cfg = (values: Record<string, string>) => ({ get: (k: string) => values[k] }) as unknown as ConfigService;

describe("cookie config", () => {
  it("defaults to secure only in production, overridable", () => {
    expect(isSecureCookies(cfg({ NODE_ENV: "production" }))).toBe(true);
    expect(isSecureCookies(cfg({ NODE_ENV: "development" }))).toBe(false);
    expect(isSecureCookies(cfg({ NODE_ENV: "production", COOKIE_SECURE: "false" }))).toBe(false);
    expect(isSecureCookies(cfg({ NODE_ENV: "test", COOKIE_SECURE: "true" }))).toBe(true);
  });

  it("uses the __Host- prefix only when secure", () => {
    expect(cookieNames(true).access).toBe("__Host-fe_access");
    expect(cookieNames(false).access).toBe("fe_access");
  });

  it("parses cookie headers defensively", () => {
    expect(parseCookies(undefined)).toEqual({});
    expect(parseCookies("a=1; b=hello%20world; c; =x; a=2")).toEqual({ a: "1", b: "hello world" });
    expect(parseCookies("bad=%E0%A4%A")).toEqual({ bad: "%E0%A4%A" });
    expect(readCookie({ headers: { cookie: "x=1" } }, "x")).toBe("1");
    expect(readCookie({}, "x")).toBeUndefined();
  });
});
