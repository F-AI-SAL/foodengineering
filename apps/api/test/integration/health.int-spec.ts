import * as request from "supertest";
import { createTestApp, TestApp } from "./helpers/app";

describe("health (integration)", () => {
  let ctx: TestApp;
  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx.app.close());

  it("GET /health keeps the legacy contract", async () => {
    const res = await request(ctx.app.getHttpServer()).get("/health").expect(200);
    expect(res.body).toMatchObject({ status: "ok", service: "api" });
  });

  it("GET /health/live is up", async () => {
    await request(ctx.app.getHttpServer()).get("/health/live").expect(200);
  });

  it("GET /health/ready checks the database", async () => {
    const res = await request(ctx.app.getHttpServer()).get("/health/ready").expect(200);
    expect(res.body).toMatchObject({ status: "ok", checks: { database: "up" } });
  });
});
