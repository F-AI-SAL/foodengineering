import { BadRequestException, NotFoundException } from "@nestjs/common";
import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { FeatureFlagsService, RETRY_AFTER_FAILURE_MS } from "./feature-flags.service";

type Row = {
  key: string;
  enabled: boolean;
  rolloutPercent: number;
  description: string | null;
  updatedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
};

const row = (over: Partial<Row> = {}): Row => ({
  key: "orders.public_enabled",
  enabled: true,
  rolloutPercent: 100,
  description: null,
  updatedBy: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...over
});

function build(ttl = "15000") {
  const tx = {
    featureFlag: { findUnique: jest.fn(), upsert: jest.fn() },
    auditLog: { create: jest.fn() }
  };
  const prisma = {
    featureFlag: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn(async (cb: (t: typeof tx) => unknown) => cb(tx))
  };
  const config = { get: jest.fn().mockReturnValue(ttl) } as unknown as ConfigService;
  const service = new FeatureFlagsService(prisma as never, config);
  return { service, prisma, tx };
}

describe("FeatureFlagsService", () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    jest.useFakeTimers().setSystemTime(new Date("2026-12-08T00:00:00Z"));
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("returns the registry default when no row exists", async () => {
    const { service } = build();
    await expect(service.isEnabled("orders.public_enabled")).resolves.toBe(true);
  });

  it("honours a stored override", async () => {
    const { service, prisma } = build();
    prisma.featureFlag.findMany.mockResolvedValue([row({ enabled: false })]);
    await expect(service.isEnabled("orders.public_enabled")).resolves.toBe(false);
  });

  it("applies partial rollout using the subject", async () => {
    const { service, prisma } = build();
    prisma.featureFlag.findMany.mockResolvedValue([row({ rolloutPercent: 0 })]);
    await expect(service.isEnabled("orders.public_enabled", "u1")).resolves.toBe(false);
    prisma.featureFlag.findMany.mockResolvedValue([row({ rolloutPercent: 100 })]);
    service.invalidate();
    await expect(service.isEnabled("orders.public_enabled", "u1")).resolves.toBe(true);
  });

  it("caches within the TTL and refreshes after it", async () => {
    const { service, prisma } = build("15000");
    await service.isEnabled("orders.public_enabled");
    await service.isEnabled("orders.public_enabled");
    expect(prisma.featureFlag.findMany).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(15_001);
    await service.isEnabled("orders.public_enabled");
    expect(prisma.featureFlag.findMany).toHaveBeenCalledTimes(2);
  });

  it("falls back to the default TTL for invalid configuration", async () => {
    const { service, prisma } = build("not-a-number");
    await service.isEnabled("orders.public_enabled");
    await service.isEnabled("orders.public_enabled");
    expect(prisma.featureFlag.findMany).toHaveBeenCalledTimes(1);
  });

  it("collapses concurrent refreshes into one query", async () => {
    const { service, prisma } = build();
    await Promise.all(Array.from({ length: 20 }, () => service.isEnabled("orders.public_enabled")));
    expect(prisma.featureFlag.findMany).toHaveBeenCalledTimes(1);
  });

  it("serves the last known value when a refresh fails, and retries soon", async () => {
    const { service, prisma } = build("15000");
    prisma.featureFlag.findMany.mockResolvedValueOnce([row({ enabled: false })]);
    await expect(service.isEnabled("orders.public_enabled")).resolves.toBe(false);

    jest.advanceTimersByTime(15_001);
    prisma.featureFlag.findMany.mockRejectedValueOnce(new Error("db down"));
    await expect(service.isEnabled("orders.public_enabled")).resolves.toBe(false); // stale, not default

    expect(prisma.featureFlag.findMany).toHaveBeenCalledTimes(2);
    await service.isEnabled("orders.public_enabled"); // within retry window: no extra query
    expect(prisma.featureFlag.findMany).toHaveBeenCalledTimes(2);

    jest.advanceTimersByTime(RETRY_AFTER_FAILURE_MS + 1);
    prisma.featureFlag.findMany.mockResolvedValueOnce([row({ enabled: true })]);
    await expect(service.isEnabled("orders.public_enabled")).resolves.toBe(true);
  });

  it("serves defaults when the very first load fails", async () => {
    const { service, prisma } = build();
    prisma.featureFlag.findMany.mockRejectedValue(new Error("db down"));
    await expect(service.isEnabled("orders.public_enabled")).resolves.toBe(true);
  });

  it("lists every registered flag merged with overrides", async () => {
    const { service, prisma } = build();
    prisma.featureFlag.findMany.mockResolvedValue([row({ enabled: false, updatedBy: "u1" })]);
    const list = await service.list();
    expect(list.map((f) => f.key)).toEqual(["orders.public_enabled", "reservations.public_enabled", "comms.sending_enabled", "payments.checkout_enabled", "auth.legacy_token_login"]);
    expect(list[0]).toMatchObject({ enabled: false, source: "database", updatedBy: "u1" });
    expect(list[1]).toMatchObject({ enabled: true, source: "default", updatedBy: null });
  });

  it("rejects unknown keys", async () => {
    const { service } = build();
    await expect(service.update("nope", { enabled: false }, "u1")).rejects.toBeInstanceOf(NotFoundException);
  });

  it("rejects an empty update", async () => {
    const { service } = build();
    await expect(service.update("orders.public_enabled", {}, "u1")).rejects.toBeInstanceOf(BadRequestException);
  });

  it("upserts, audits (with reason) and invalidates the cache", async () => {
    const { service, prisma, tx } = build();
    await service.isEnabled("orders.public_enabled");
    tx.featureFlag.findUnique.mockResolvedValue(null);
    tx.featureFlag.upsert.mockResolvedValue(row({ enabled: false, updatedBy: "u1", updatedAt: new Date(1) }));

    const view = await service.update("orders.public_enabled", { enabled: false, reason: "incident 42" }, "u1");

    expect(view).toMatchObject({ enabled: false, source: "database", updatedBy: "u1" });
    expect(tx.featureFlag.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ key: "orders.public_enabled", enabled: false, rolloutPercent: 100 }),
        update: expect.objectContaining({ enabled: false, updatedBy: "u1" })
      })
    );
    expect(tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "feature_flag.updated",
        entityId: "orders.public_enabled",
        afterJson: expect.objectContaining({ enabled: false, reason: "incident 42" })
      })
    });
    await service.isEnabled("orders.public_enabled");
    expect(prisma.featureFlag.findMany).toHaveBeenCalledTimes(2); // cache was invalidated
  });

  it("records the previous stored value in the audit entry", async () => {
    const { service, tx } = build();
    tx.featureFlag.findUnique.mockResolvedValue(row({ enabled: false, rolloutPercent: 40 }));
    tx.featureFlag.upsert.mockResolvedValue(row({ enabled: true, rolloutPercent: 40 }));
    await service.update("orders.public_enabled", { enabled: true }, null);
    expect(tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ beforeJson: { enabled: false, rolloutPercent: 40 } })
    });
  });
});
