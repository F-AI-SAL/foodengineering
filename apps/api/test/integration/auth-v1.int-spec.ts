import * as bcrypt from "bcryptjs";
import * as request from "supertest";
import { createTestApp, TestApp } from "./helpers/app";
import { truncateAll } from "./helpers/db";
import { totpAt } from "../../src/auth/mfa/totp";

const PASSWORD = "Correct-horse-1";

describe("auth v1: cookie sessions, refresh rotation and MFA (integration)", () => {
  let ctx: TestApp;
  const http = () => request(ctx.app.getHttpServer());

  const makeUser = async (role: "admin" | "customer" = "admin", email = `${role}@example.test`) =>
    ctx.prisma.user.create({
      data: { name: role, email, role, passwordHash: await bcrypt.hash(PASSWORD, 4) }
    });

  const cookieValue = (res: request.Response, name: string): string | undefined => {
    const raw = ([] as string[]).concat((res.headers["set-cookie"] as unknown as string[]) ?? []);
    const hit = raw.find((c) => c.startsWith(`${name}=`));
    return hit?.split(";")[0].slice(name.length + 1);
  };
  const cookieHeader = (res: request.Response) =>
    ["fe_access", "fe_refresh", "fe_csrf"]
      .map((n) => ({ n, v: cookieValue(res, n) }))
      .filter((c) => c.v)
      .map((c) => `${c.n}=${c.v}`)
      .join("; ");

  const login = (email = "admin@example.test", password = PASSWORD) =>
    http().post("/v1/auth/login").send({ email, password });

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  beforeEach(async () => {
    await truncateAll(ctx.prisma);
    delete process.env.MFA_ENFORCE_FROM;
  });
  afterAll(() => ctx.app.close());

  describe("login and cookies", () => {
    it("sets httpOnly access/refresh cookies and a readable csrf cookie", async () => {
      await makeUser();
      const res = await login().expect(200);
      expect(res.body.status).toBe("authenticated");
      expect(res.body.csrfToken).toBe(cookieValue(res, "fe_csrf"));
      const raw = (res.headers["set-cookie"] as unknown as string[]).join("\n");
      expect(raw).toMatch(/fe_access=[^;]+;.*HttpOnly/);
      expect(raw).toMatch(/fe_refresh=[^;]+;.*HttpOnly/);
      expect(raw).not.toMatch(/fe_csrf=[^\n]*HttpOnly/);
      expect(res.body.accessToken).toBeUndefined();
    });

    it("rejects wrong credentials with 401", async () => {
      await makeUser();
      await login("admin@example.test", "wrong-password").expect(401);
    });

    it("authenticates /me from the cookie", async () => {
      await makeUser();
      const res = await login().expect(200);
      const me = await http().get("/v1/auth/me").set("Cookie", cookieHeader(res)).expect(200);
      expect(me.body.email ?? me.body.user?.email).toBe("admin@example.test");
      await http().get("/v1/auth/me").expect(401);
    });

    it("issues a short-lived websocket token", async () => {
      await makeUser();
      const res = await login().expect(200);
      const ws = await http().post("/v1/auth/ws-token").set("Cookie", cookieHeader(res)).set("x-csrf-token", res.body.csrfToken).expect(200);
      expect(ws.body.expiresInSeconds).toBe(120);
      await http().get("/v1/auth/me").set("Authorization", `Bearer ${ws.body.token}`).expect(200);
    });
  });

  describe("csrf", () => {
    it("blocks cookie-authenticated writes without the csrf header", async () => {
      await makeUser();
      const res = await login().expect(200);
      await http().post("/v1/auth/ws-token").set("Cookie", cookieHeader(res)).expect(403);
      await http().post("/v1/auth/ws-token").set("Cookie", cookieHeader(res)).set("x-csrf-token", "nope").expect(403);
    });

    it("requires csrf for refresh and logout", async () => {
      await makeUser();
      const res = await login().expect(200);
      await http().post("/v1/auth/refresh").set("Cookie", cookieHeader(res)).expect(403);
      await http().post("/v1/auth/logout").set("Cookie", cookieHeader(res)).expect(403);
    });
  });

  describe("refresh rotation", () => {
    it("rotates the refresh token and revokes the family when an old one is replayed", async () => {
      await makeUser();
      const first = await login().expect(200);
      const second = await http()
        .post("/v1/auth/refresh")
        .set("Cookie", cookieHeader(first))
        .set("x-csrf-token", first.body.csrfToken)
        .expect(200);
      expect(cookieValue(second, "fe_refresh")).toBeTruthy();
      expect(cookieValue(second, "fe_refresh")).not.toBe(cookieValue(first, "fe_refresh"));

      // Replaying the first (already rotated) token is theft: reject and kill the family.
      await http().post("/v1/auth/refresh").set("Cookie", cookieHeader(first)).set("x-csrf-token", first.body.csrfToken).expect(401);
      await http().post("/v1/auth/refresh").set("Cookie", cookieHeader(second)).set("x-csrf-token", second.body.csrfToken).expect(401);
    });

    it("rejects refresh without a cookie", async () => {
      await http().post("/v1/auth/refresh").expect(403); // CSRF check runs first
      const csrf = "x".repeat(20);
      await http().post("/v1/auth/refresh").set("Cookie", `fe_csrf=${csrf}`).set("x-csrf-token", csrf).expect(401);
    });
  });

  describe("logout", () => {
    it("logout revokes the refresh token", async () => {
      await makeUser();
      const res = await login().expect(200);
      await http().post("/v1/auth/logout").set("Cookie", cookieHeader(res)).set("x-csrf-token", res.body.csrfToken).expect(200);
      await http().post("/v1/auth/refresh").set("Cookie", cookieHeader(res)).set("x-csrf-token", res.body.csrfToken).expect(401);
    });

    it("logout-all revokes every session of the user", async () => {
      await makeUser();
      const a = await login().expect(200);
      const b = await login().expect(200);
      await http().post("/v1/auth/logout-all").set("Cookie", cookieHeader(a)).set("x-csrf-token", a.body.csrfToken).expect(200);
      await http().post("/v1/auth/refresh").set("Cookie", cookieHeader(b)).set("x-csrf-token", b.body.csrfToken).expect(401);
    });
  });

  describe("MFA", () => {
    const enroll = async (res: request.Response) => {
      const start = await http()
        .post("/v1/auth/mfa/enroll/start")
        .set("Cookie", cookieHeader(res))
        .set("x-csrf-token", res.body.csrfToken)
        .expect(200);
      const secret: string = start.body.secret;
      const confirm = await http()
        .post("/v1/auth/mfa/enroll/confirm")
        .set("Cookie", cookieHeader(res))
        .set("x-csrf-token", res.body.csrfToken)
        .send({ code: totpAt(secret, Date.now()) })
        .expect(200);
      return { secret, recoveryCodes: confirm.body.recoveryCodes as string[] };
    };

    it("enrolls, then requires a code at login", async () => {
      await makeUser();
      const { secret, recoveryCodes } = await enroll(await login().expect(200));
      expect(recoveryCodes).toHaveLength(10);

      const step1 = await login().expect(200);
      expect(step1.body.status).toBe("mfa_required");
      expect(cookieValue(step1, "fe_access")).toBeUndefined();

      // The enrollment code consumed the current step (replay protection); use the next step.
      const code = totpAt(secret, Date.now() + 30_000);
      await http().post("/v1/auth/mfa/verify").send({ mfaToken: step1.body.mfaToken, code: "000000" }).expect(401);
      const ok = await http().post("/v1/auth/mfa/verify").send({ mfaToken: step1.body.mfaToken, code }).expect(200);
      expect(ok.body.status).toBe("authenticated");
      expect(cookieValue(ok, "fe_access")).toBeTruthy();

      // Same code again is a replay.
      await http().post("/v1/auth/mfa/verify").send({ mfaToken: step1.body.mfaToken, code }).expect(401);
    });

    it("accepts a recovery code exactly once", async () => {
      await makeUser();
      const { recoveryCodes } = await enroll(await login().expect(200));
      const t1 = (await login().expect(200)).body.mfaToken;
      await http().post("/v1/auth/mfa/verify").send({ mfaToken: t1, code: recoveryCodes[0] }).expect(200);
      const t2 = (await login().expect(200)).body.mfaToken;
      await http().post("/v1/auth/mfa/verify").send({ mfaToken: t2, code: recoveryCodes[0] }).expect(401);
    });

    it("blocks the legacy token login for enrolled users", async () => {
      await makeUser();
      await enroll(await login().expect(200));
      await http().post("/auth/login").send({ email: "admin@example.test", password: PASSWORD }).expect(403);
    });

    it("forces staff to enroll once MFA_ENFORCE_FROM has passed, and not customers", async () => {
      process.env.MFA_ENFORCE_FROM = "2000-01-01T00:00:00Z";
      await makeUser("admin");
      await makeUser("customer");
      const res = await login().expect(200);
      expect(res.body.status).toBe("mfa_enrollment_required");
      expect(cookieValue(res, "fe_access")).toBeUndefined();
      await http().post("/auth/login").send({ email: "admin@example.test", password: PASSWORD }).expect(403);

      const start = await http().post("/v1/auth/mfa/enroll-login/start").send({ mfaToken: res.body.mfaToken }).expect(200);
      const done = await http()
        .post("/v1/auth/mfa/enroll-login/confirm")
        .send({ mfaToken: res.body.mfaToken, code: totpAt(start.body.secret, Date.now()) })
        .expect(200);
      expect(done.body.status).toBe("authenticated");
      expect(done.body.recoveryCodes).toHaveLength(10);

      const customer = await login("customer@example.test").expect(200);
      expect(customer.body.status).toBe("authenticated");
    });

    it("rejects an enrollment token where a login token is required, and vice versa", async () => {
      process.env.MFA_ENFORCE_FROM = "2000-01-01T00:00:00Z";
      await makeUser();
      const res = await login().expect(200);
      await http().post("/v1/auth/mfa/verify").send({ mfaToken: res.body.mfaToken, code: "123456" }).expect(401);
    });
  });

  describe("legacy login", () => {
    it("still works for non-enrolled users and can be switched off by the flag", async () => {
      await makeUser();
      await http().post("/auth/login").send({ email: "admin@example.test", password: PASSWORD }).expect(201);
      await ctx.prisma.featureFlag.upsert({
        where: { key: "auth.legacy_token_login" },
        create: { key: "auth.legacy_token_login", enabled: false },
        update: { enabled: false }
      });
      const res = await http().post("/auth/login").send({ email: "admin@example.test", password: PASSWORD });
      expect([403, 503]).toContain(res.status);
    });
  });
});
