import { execFileSync } from "child_process";
import { randomBytes } from "crypto";
import { join } from "path";

/**
 * Creates an isolated Postgres schema for this run and applies every committed migration to it
 * (the same `prisma migrate deploy` production uses). Requires TEST_DATABASE_URL pointing at any
 * reachable database, e.g. the one from `docker compose up` or the CI service container.
 */
export default async function globalSetup() {
  const base = process.env.TEST_DATABASE_URL;
  if (!base) {
    throw new Error(
      "TEST_DATABASE_URL is required for integration tests, e.g. postgresql://postgres:postgres@localhost:5432/aclass_bistro"
    );
  }

  const schema = `it_${randomBytes(6).toString("hex")}`;
  const url = new URL(base);
  url.searchParams.set("schema", schema);

  process.env.IT_BASE_DATABASE_URL = base;
  process.env.IT_SCHEMA = schema;
  process.env.DATABASE_URL = url.toString();

  execFileSync("npx", ["prisma", "migrate", "deploy"], {
    cwd: join(__dirname, "../.."),
    env: { ...process.env, DATABASE_URL: url.toString() },
    stdio: "inherit"
  });
}
