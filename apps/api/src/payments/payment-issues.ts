import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { Finding, fingerprint } from "./ledger";

type Db = PrismaService | Prisma.TransactionClient;

/** Opens (or refreshes, or re-opens) the issue for a finding. One row per kind + reference, so alerts do not pile up. */
export async function raiseIssue(db: Db, finding: Finding, runId?: string): Promise<void> {
  const ref = finding.providerRef ?? finding.paymentId ?? "unknown";
  const key = fingerprint(finding.kind, ref);
  await db.reconciliationIssue.upsert({
    where: { fingerprint: key },
    create: {
      fingerprint: key,
      kind: finding.kind,
      paymentId: finding.paymentId,
      providerRef: finding.providerRef,
      expectedMinor: finding.expectedMinor,
      actualMinor: finding.actualMinor,
      detail: finding.detail.slice(0, 500),
      runId
    },
    update: {
      status: "open",
      resolvedAt: null,
      lastSeenAt: new Date(),
      detail: finding.detail.slice(0, 500),
      expectedMinor: finding.expectedMinor,
      actualMinor: finding.actualMinor,
      ...(runId ? { runId } : {})
    }
  });
}
