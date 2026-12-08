import "reflect-metadata";
import { ExecutionContext, ForbiddenException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { IS_PUBLIC_KEY } from "../../auth/public.decorator";
import { ROLES_KEY } from "../../roles/roles.decorator";
import { AUTHORIZE_KEY } from "./authorize.decorator";
import { PolicyGuard, parsePolicyMode } from "./policy.guard";

const make = (mode: string) => new PolicyGuard(new Reflector(), { get: () => mode } as never);

const ctx = (user: { sub: string; role: string } | undefined, meta: Record<string, unknown>): ExecutionContext => {
  const handler = () => undefined;
  Object.entries(meta).forEach(([k, v]) => Reflect.defineMetadata(k, v, handler));
  return {
    getType: () => "http",
    getHandler: () => handler,
    getClass: () => class {},
    switchToHttp: () => ({ getRequest: () => ({ user, method: "GET", url: "/x" }) })
  } as unknown as ExecutionContext;
};

describe("parsePolicyMode", () => {
  it("defaults to audit and validates", () => {
    expect(parsePolicyMode(undefined)).toBe("audit");
    expect(parsePolicyMode("ENFORCE")).toBe("enforce");
    expect(() => parsePolicyMode("strict")).toThrow();
  });
});

describe("PolicyGuard", () => {
  const admin = { sub: "u1", role: "admin" };
  const customer = { sub: "u2", role: "customer" };

  it("passes public routes and non-http contexts", () => {
    expect(make("enforce").canActivate(ctx(undefined, { [IS_PUBLIC_KEY]: true }))).toBe(true);
    expect(make("enforce").canActivate({ getType: () => "ws" } as ExecutionContext)).toBe(true);
  });
  it("is a no-op when off", () => {
    expect(make("off").canActivate(ctx(undefined, {}))).toBe(true);
  });
  it("denies undeclared routes when enforcing, allows them in audit", () => {
    expect(() => make("enforce").canActivate(ctx(admin, {}))).toThrow(ForbiddenException);
    expect(make("audit").canActivate(ctx(admin, {}))).toBe(true);
  });
  it("denies unauthenticated callers on protected routes", () => {
    expect(() => make("enforce").canActivate(ctx(undefined, { [AUTHORIZE_KEY]: "auth:session" }))).toThrow(ForbiddenException);
  });
  it("evaluates @Authorize actions through the matrix", () => {
    expect(make("enforce").canActivate(ctx(customer, { [AUTHORIZE_KEY]: "auth:session" }))).toBe(true);
  });
  it("adapts legacy @Roles", () => {
    expect(make("enforce").canActivate(ctx(admin, { [ROLES_KEY]: ["admin"] }))).toBe(true);
    expect(() => make("enforce").canActivate(ctx(customer, { [ROLES_KEY]: ["admin"] }))).toThrow(ForbiddenException);
    expect(make("audit").canActivate(ctx(customer, { [ROLES_KEY]: ["admin"] }))).toBe(true);
  });
});
