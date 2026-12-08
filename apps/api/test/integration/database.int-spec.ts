import { PrismaClient } from "@prisma/client";

describe("database migrations (integration)", () => {
  const prisma = new PrismaClient();
  afterAll(() => prisma.$disconnect());

  it("applied every committed migration successfully", async () => {
    const rows = await prisma.$queryRaw<{ migration_name: string; finished_at: Date | null; rolled_back_at: Date | null }[]>`
      SELECT migration_name, finished_at, rolled_back_at FROM _prisma_migrations ORDER BY migration_name`;
    expect(rows.length).toBeGreaterThanOrEqual(8);
    expect(rows.every((r) => r.finished_at !== null && r.rolled_back_at === null)).toBe(true);
    expect(rows.map((r) => r.migration_name)).toContain("20261208090000_feature_flags");
  });

  it("enforces the FeatureFlag rolloutPercent range at the database level", async () => {
    await expect(
      prisma.$executeRaw`INSERT INTO "FeatureFlag" ("key","rolloutPercent","updatedAt") VALUES ('t.bad', 101, now())`
    ).rejects.toThrow();
    await expect(
      prisma.$executeRaw`INSERT INTO "FeatureFlag" ("key","rolloutPercent","updatedAt") VALUES ('t.bad', -1, now())`
    ).rejects.toThrow();
  });
});
