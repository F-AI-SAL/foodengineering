import * as request from "supertest";
import { createTestApp, TestApp } from "./helpers/app";
import { bearer } from "./helpers/auth";
import { truncateAll } from "./helpers/db";

describe("edge protections (integration)", () => {
  describe("rate limits", () => {
    let ctx: TestApp;
    const http = () => request(ctx.app.getHttpServer());
    // Fresh app per test: the throttler's in-memory counters (and blocks) live as long as the app.
    beforeEach(async () => {
      ctx = await createTestApp();
    });
    afterEach(async () => {
      await ctx.app.close();
      process.env.RATE_LIMIT_AUTH_PER_MIN = "100000";
      process.env.RATE_LIMIT_LOGIN_PER_ACCOUNT = "100000";
    });

    it("throttles the login endpoint per IP", async () => {
      process.env.RATE_LIMIT_AUTH_PER_MIN = "3";
      const statuses: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        statuses.push((await http().post("/v1/auth/login").send({ email: "ip@example.test", password: "x".repeat(8) })).status);
      }
      expect(statuses.slice(0, 3)).toEqual([401, 401, 401]);
      expect(statuses.slice(3)).toEqual([429, 429]);
    });

    it("throttles repeated guesses against one account regardless of the route limit", async () => {
      process.env.RATE_LIMIT_LOGIN_PER_ACCOUNT = "2";
      const send = (email: string) => http().post("/v1/auth/login").send({ email, password: "x".repeat(8) });
      expect((await send("victim@example.test")).status).toBe(401);
      expect((await send("victim@example.test")).status).toBe(401);
      expect((await send("victim@example.test")).status).toBe(429);
      expect((await send("someone-else@example.test")).status).toBe(401);
    });

    it("never throttles health probes", async () => {
      process.env.RATE_LIMIT_DEFAULT_PER_MIN = "1";
      try {
        for (let i = 0; i < 4; i += 1) {
          await http().get("/health/live").expect(200);
        }
      } finally {
        process.env.RATE_LIMIT_DEFAULT_PER_MIN = "100000";
      }
    });
  });

  describe("origin lock", () => {
    let ctx: TestApp;
    const http = () => request(ctx.app.getHttpServer());
    beforeAll(async () => {
      process.env.ORIGIN_SHARED_SECRET = "edge-secret-0123456789";
      ctx = await createTestApp();
    });
    afterAll(async () => {
      delete process.env.ORIGIN_SHARED_SECRET;
      await ctx.app.close();
    });

    it("rejects requests that bypass the edge, but keeps health probes open", async () => {
      await http().get("/feature-flags").set("Authorization", bearer("admin")).expect(403);
      await http().get("/feature-flags").set("Authorization", bearer("admin")).set("x-origin-secret", "wrong").expect(403);
      await http().get("/feature-flags").set("Authorization", bearer("admin")).set("x-origin-secret", "edge-secret-0123456789").expect(200);
      await http().get("/health/live").expect(200);
    });
  });

  describe("headers and policy", () => {
    let ctx: TestApp;
    const http = () => request(ctx.app.getHttpServer());
    beforeAll(async () => {
      ctx = await createTestApp();
    });
    beforeEach(() => truncateAll(ctx.prisma));
    afterAll(() => ctx.app.close());

    it("sends security headers and hides the framework", async () => {
      const res = await http().get("/health/live").expect(200);
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["x-powered-by"]).toBeUndefined();
    });

    it("denies non-staff roles on staff routes and rejects unauthenticated calls", async () => {
      await http().get("/feature-flags").expect(401);
      await http().get("/feature-flags").set("Authorization", bearer("customer")).expect(403);
    });

    it("rejects tokens that are not access tokens", async () => {
      const { JwtService } = await import("@nestjs/jwt");
      const jwt = new JwtService({ secret: process.env.JWT_SECRET });
      const token = jwt.sign({ sub: "u", role: "admin", email: "a@example.test", typ: "mfa" }, { expiresIn: "5m" });
      await http().get("/feature-flags").set("Authorization", `Bearer ${token}`).expect(401);
    });
  });
});
