import { ExecutionContext, ServiceUnavailableException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { RequireFlagGuard } from "./require-flag.guard";

function context(user?: { sub?: string }) {
  const setHeader = jest.fn();
  const ctx = {
    getHandler: () => function handler() {},
    getClass: () => class Target {},
    switchToHttp: () => ({
      getRequest: () => ({ user, ip: "10.0.0.9" }),
      getResponse: () => ({ setHeader })
    })
  } as unknown as ExecutionContext;
  return { ctx, setHeader };
}

describe("RequireFlagGuard", () => {
  const build = (flag: string | undefined, enabled: boolean) => {
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue(flag) } as unknown as Reflector;
    const flags = { isEnabled: jest.fn().mockResolvedValue(enabled) };
    return { guard: new RequireFlagGuard(reflector, flags as never), flags };
  };

  it("allows routes without a flag", async () => {
    const { guard, flags } = build(undefined, false);
    await expect(guard.canActivate(context().ctx)).resolves.toBe(true);
    expect(flags.isEnabled).not.toHaveBeenCalled();
  });

  it("allows when the flag is enabled", async () => {
    const { guard } = build("orders.public_enabled", true);
    await expect(guard.canActivate(context().ctx)).resolves.toBe(true);
  });

  it("returns 503 with Retry-After when disabled", async () => {
    const { guard } = build("orders.public_enabled", false);
    const { ctx, setHeader } = context();
    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(setHeader).toHaveBeenCalledWith("Retry-After", "60");
  });

  it("evaluates with the authenticated user, else the client IP", async () => {
    const { guard, flags } = build("orders.public_enabled", true);
    await guard.canActivate(context({ sub: "user-7" }).ctx);
    expect(flags.isEnabled).toHaveBeenLastCalledWith("orders.public_enabled", "user-7");
    await guard.canActivate(context().ctx);
    expect(flags.isEnabled).toHaveBeenLastCalledWith("orders.public_enabled", "10.0.0.9");
  });
});
