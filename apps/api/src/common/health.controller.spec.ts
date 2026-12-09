import { ServiceUnavailableException } from "@nestjs/common";
import { HealthController, READINESS_TIMEOUT_MS } from "./health.controller";

describe("HealthController", () => {
  const originalSha = process.env.RENDER_GIT_COMMIT;
  afterEach(() => {
    jest.useRealTimers();
    if (originalSha === undefined) delete process.env.RENDER_GIT_COMMIT;
    else process.env.RENDER_GIT_COMMIT = originalSha;
  });

  const build = (queryRaw: jest.Mock) => new HealthController({ $queryRaw: queryRaw } as never, { stats: jest.fn() } as never);

  it("keeps the legacy /health shape", () => {
    expect(build(jest.fn()).status()).toMatchObject({ status: "ok", service: "api" });
  });

  it("live does not touch the database", () => {
    const query = jest.fn();
    expect(build(query).live()).toMatchObject({ status: "ok" });
    expect(query).not.toHaveBeenCalled();
  });

  it("ready reports database up and the deployed version", async () => {
    process.env.RENDER_GIT_COMMIT = "abc123";
    const body = await build(jest.fn().mockResolvedValue([{ "?column?": 1 }])).ready();
    expect(body).toMatchObject({ status: "ok", checks: { database: "up" }, version: "abc123" });
  });

  it("ready returns 503 when the database errors", async () => {
    await expect(build(jest.fn().mockRejectedValue(new Error("boom"))).ready()).rejects.toBeInstanceOf(
      ServiceUnavailableException
    );
  });

  it("ready returns 503 when the database hangs", async () => {
    jest.useFakeTimers();
    const pending = build(jest.fn().mockReturnValue(new Promise(() => undefined))).ready();
    const assertion = expect(pending).rejects.toBeInstanceOf(ServiceUnavailableException);
    await jest.advanceTimersByTimeAsync(READINESS_TIMEOUT_MS + 1);
    await assertion;
  });
});
