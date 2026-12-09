import "reflect-metadata";
import { ExecutionContext, ForbiddenException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { CsrfGuard, CSRF_PROTECTED_KEY } from "./csrf.guard";
import { originLock } from "./origin-lock";
import { parseTrustProxy } from "../app.setup";
import { ttlToMs } from "../auth/session/session.service";

const config = (values: Record<string, string> = {}) => ({ get: (k: string) => values[k] }) as never;

const ctx = (req: Record<string, unknown>, handlerMeta: Record<string, unknown> = {}): ExecutionContext => {
  const handler = () => undefined;
  Object.entries(handlerMeta).forEach(([k, v]) => Reflect.defineMetadata(k, v, handler));
  return {
    getType: () => "http",
    getHandler: () => handler,
    getClass: () => class {},
    switchToHttp: () => ({ getRequest: () => req })
  } as unknown as ExecutionContext;
};

describe("CsrfGuard", () => {
  const guard = new CsrfGuard(new Reflector(), config({ COOKIE_SECURE: "false" }));

  it("ignores safe methods", () => {
    expect(guard.canActivate(ctx({ method: "GET", headers: { cookie: "fe_access=a" } }))).toBe(true);
  });
  it("ignores bearer-authenticated requests", () => {
    expect(guard.canActivate(ctx({ method: "POST", headers: { authorization: "Bearer x", cookie: "fe_access=a" } }))).toBe(true);
  });
  it("ignores requests without an access cookie", () => {
    expect(guard.canActivate(ctx({ method: "POST", headers: {} }))).toBe(true);
  });
  it("requires matching header and cookie for cookie-authenticated writes", () => {
    const base = { method: "POST", headers: { cookie: "fe_access=a; fe_csrf=tok" } };
    expect(() => guard.canActivate(ctx(base))).toThrow(ForbiddenException);
    expect(() => guard.canActivate(ctx({ ...base, headers: { ...base.headers, "x-csrf-token": "bad" } }))).toThrow(ForbiddenException);
    expect(guard.canActivate(ctx({ ...base, headers: { ...base.headers, "x-csrf-token": "tok" } }))).toBe(true);
  });
  it("enforces csrf on routes marked @CsrfProtected even without an access cookie", () => {
    const req = { method: "POST", headers: { cookie: "fe_refresh=r" } };
    expect(() => guard.canActivate(ctx(req, { [CSRF_PROTECTED_KEY]: true }))).toThrow(ForbiddenException);
  });
});

describe("originLock", () => {
  const run = (path: string, headers: Record<string, string> = {}) => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    originLock("s3cret")({ path, headers } as never, res as never, next);
    return { res, next };
  };
  it("allows the correct secret", () => expect(run("/orders", { "x-origin-secret": "s3cret" }).next).toHaveBeenCalled());
  it("rejects missing and wrong secrets", () => {
    expect(run("/orders").res.status).toHaveBeenCalledWith(403);
    expect(run("/orders", { "x-origin-secret": "s3cre" }).res.status).toHaveBeenCalledWith(403);
  });
  it("keeps health probes open", () => {
    expect(run("/health/ready").next).toHaveBeenCalled();
    expect(run("/health").next).toHaveBeenCalled();
  });
});

describe("parseTrustProxy", () => {
  it.each([
    [undefined, 1],
    ["2", 2],
    ["false", false],
    ["0", false],
    ["true", true],
    ["loopback", "loopback"]
  ])("%s -> %s", (raw, expected) => expect(parseTrustProxy(raw as string | undefined)).toBe(expected));
});

describe("ttlToMs", () => {
  it.each([
    ["10m", 600_000],
    ["30s", 30_000],
    ["2h", 7_200_000],
    ["1d", 86_400_000],
    ["45", 45_000],
    ["250ms", 250]
  ])("%s", (raw, ms) => expect(ttlToMs(raw)).toBe(ms));
  it("rejects garbage", () => expect(() => ttlToMs("soon")).toThrow());
});
