import * as request from "supertest";
import { createTestApp, TestApp } from "./helpers/app";
import { bearer } from "./helpers/auth";
import { truncateAll } from "./helpers/db";

describe("feature flags and kill switches (integration)", () => {
  let ctx: TestApp;
  const http = () => request(ctx.app.getHttpServer());

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  beforeEach(async () => {
    await truncateAll(ctx.prisma);
  });
  afterAll(() => ctx.app.close());

  describe("admin API", () => {
    it("requires authentication", async () => {
      await http().get("/feature-flags").expect(401);
      await http().put("/feature-flags/orders.public_enabled").send({ enabled: false }).expect(401);
    });

    it("lets managers read but not write", async () => {
      const list = await http().get("/feature-flags").set("Authorization", bearer("manager")).expect(200);
      expect(list.body.map((f: { key: string }) => f.key)).toEqual([
        "orders.public_enabled",
        "reservations.public_enabled",
        "comms.sending_enabled",
        "payments.checkout_enabled",
        "auth.legacy_token_login"
      ]);
      expect(list.body[0]).toMatchObject({ enabled: true, source: "default" });
      await http()
        .put("/feature-flags/orders.public_enabled")
        .set("Authorization", bearer("manager"))
        .send({ enabled: false })
        .expect(403);
    });

    it("forbids non-staff roles entirely", async () => {
      await http().get("/feature-flags").set("Authorization", bearer("customer")).expect(403);
      await http().get("/feature-flags").set("Authorization", bearer("rider")).expect(403);
    });

    it("validates input strictly", async () => {
      const auth = bearer("admin");
      const put = (key: string, body: object) => http().put(`/feature-flags/${key}`).set("Authorization", auth).send(body);
      await put("nope", { enabled: false }).expect(404);
      await put("orders.public_enabled", {}).expect(400);
      await put("orders.public_enabled", { enabled: "false" }).expect(400); // must not coerce to true
      await put("orders.public_enabled", { rolloutPercent: 101 }).expect(400);
      await put("orders.public_enabled", { enabled: false, surprise: 1 }).expect(400);
    });

    it("persists changes and writes an audit entry", async () => {
      await http()
        .put("/feature-flags/orders.public_enabled")
        .set("Authorization", bearer("owner", "owner-1"))
        .send({ enabled: false, reason: "payment incident" })
        .expect(200)
        .expect((res) => expect(res.body).toMatchObject({ enabled: false, source: "database", updatedBy: "owner-1" }));

      const audit = await ctx.prisma.auditLog.findMany({ where: { entityType: "FeatureFlag" } });
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        action: "feature_flag.updated",
        entityId: "orders.public_enabled",
        actorUserId: "owner-1",
        beforeJson: { enabled: true, rolloutPercent: 100, source: "default" },
        afterJson: { enabled: false, rolloutPercent: 100, reason: "payment incident" }
      });
    });
  });

  describe("kill switches", () => {
    const setFlag = (key: string, enabled: boolean) =>
      http().put(`/feature-flags/${key}`).set("Authorization", bearer("admin")).send({ enabled }).expect(200);

    it("POST /orders is reachable by default (reaches validation)", async () => {
      await http().post("/orders").send({}).expect(400);
    });

    it("POST /orders returns 503 with Retry-After while disabled, and recovers when re-enabled", async () => {
      await setFlag("orders.public_enabled", false);
      const blocked = await http().post("/orders").send({}).expect(503);
      expect(blocked.body).toMatchObject({ code: "FEATURE_DISABLED" });
      expect(blocked.headers["retry-after"]).toBe("60");

      await setFlag("orders.public_enabled", true);
      await http().post("/orders").send({}).expect(400);
    });

    it("POST /reservations is gated independently", async () => {
      await setFlag("reservations.public_enabled", false);
      await http().post("/reservations").send({}).expect(503);
      await http().post("/orders").send({}).expect(400); // orders unaffected
    });

    it("staff-only routes are not affected by the public kill switches", async () => {
      await setFlag("orders.public_enabled", false);
      await http().get("/orders").set("Authorization", bearer("admin")).expect(200);
    });
  });
});
