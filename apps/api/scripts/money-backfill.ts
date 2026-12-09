import { NestFactory } from "@nestjs/core";
import { AppModule } from "../src/app.module";
import { MoneyBackfillService } from "../src/money/money-backfill.service";

/** One-off / on-demand backfill + verification. Safe to re-run; run it with the production DATABASE_URL. */
async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ["error", "warn"] });
  try {
    const service = app.get(MoneyBackfillService);
    const updated = await service.backfillAll();
    const report = await service.verify();
    console.log(JSON.stringify({ updated, report }, null, 2));
    process.exitCode = report.ok ? 0 : 1;
  } finally {
    await app.close();
  }
}

void main();
