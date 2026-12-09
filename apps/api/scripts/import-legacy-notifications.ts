import { Client } from "pg";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "../src/app.module";
import { CommsService } from "../src/comms/comms.service";
import { mapLegacyNotification } from "../src/comms/legacy-import";
import { PrismaService } from "../src/prisma/prisma.service";
import { pgConnectionString } from "../src/realtime/realtime-bus.service";

/**
 * Copies still-pending messages from the retired notifications service's database into this API's job queue, so nothing
 * queued at the moment of the COMMS_MODE=inprocess cutover is lost. Dry run by default; pass --apply to write.
 * Safe to re-run: each message is deduplicated by its legacy id.
 *
 *   LEGACY_DATABASE_URL=postgresql://.../notifications_db npx ts-node scripts/import-legacy-notifications.ts [--apply]
 *
 * Do this AFTER setting COMMS_MODE=inprocess and stopping the old worker, so the same message is not sent by both.
 */
async function main() {
  const url = process.env.LEGACY_DATABASE_URL;
  if (!url) throw new Error("LEGACY_DATABASE_URL is required");
  const apply = process.argv.includes("--apply");
  const legacy = new Client({ connectionString: pgConnectionString(url) });
  await legacy.connect();
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ["error", "warn"] });
  try {
    const { rows } = await legacy.query(
      `SELECT id, channel, "payloadJson", status FROM "NotificationJob" WHERE status IN ('queued','processing') ORDER BY "createdAt"`
    );
    const comms = app.get(CommsService);
    const prisma = app.get(PrismaService);
    let queued = 0;
    let skipped = 0;
    const reasons: Record<string, number> = {};
    for (const row of rows) {
      const mapped = mapLegacyNotification(row);
      if ("reason" in mapped) {
        skipped += 1;
        reasons[mapped.reason] = (reasons[mapped.reason] ?? 0) + 1;
        continue;
      }
      if (apply) await comms.enqueue(prisma, mapped.payload, mapped.dedupeKey);
      queued += 1;
    }
    console.log(JSON.stringify({ mode: apply ? "applied" : "dry-run", found: rows.length, queued, skipped, reasons }, null, 2));
  } finally {
    await app.close();
    await legacy.end();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
