import { Inject, Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Cron } from "@nestjs/schedule";
import { backgroundEnabled } from "../jobs";
import { PrismaService } from "../prisma/prisma.service";
import {
  Finding,
  LocalPayment,
  SELF_CLEARING,
  cleanStreakDays,
  compareOne,
  fingerprint,
  ledgerFinding,
  missingAtProvider,
  missingLocally,
  staleCreated
} from "./ledger";
import { PaymentEventsService } from "./payment-events.service";
import { raiseIssue } from "./payment-issues";
import { PaymentProvider } from "./payment-provider";
import { parsePaymentsMode } from "./payments.service";
import { PAYMENT_PROVIDER } from "./payments.tokens";

export interface RunOptions {
  from?: Date;
  to?: Date;
  trigger?: "cron" | "manual";
  now?: Date;
}

/**
 * Compares our records with the provider's, over a time window, and repairs the one case that is safe to repair
 * automatically (the provider says paid, a webhook never reached us). Everything else becomes an open issue.
 * The window ends a few minutes ago so payments still in flight are not reported.
 */
@Injectable()
export class ReconciliationService {
  private readonly logger = new Logger(ReconciliationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: PaymentEventsService,
    private readonly config: ConfigService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider | null
  ) {}

  @Cron("50 2 * * *")
  async nightly() {
    const mode = parsePaymentsMode(this.config.get<string>("PAYMENTS_MODE") ?? process.env.PAYMENTS_MODE);
    if (!backgroundEnabled() || !this.provider || mode === "off") return;
    try {
      await this.run({ trigger: "cron" });
    } catch (error) {
      this.logger.error(`payments.reconciliation_failed: ${(error as Error).message}`);
    }
  }

  async run(opts: RunOptions = {}) {
    if (!this.provider) throw new Error("no payment provider configured");
    const now = opts.now ?? new Date();
    const to = opts.to ?? new Date(now.getTime() - 5 * 60_000);
    const from = opts.from ?? new Date(now.getTime() - 48 * 3_600_000);
    const run = await this.prisma.reconciliationRun.create({ data: { trigger: opts.trigger ?? "manual", windowFrom: from, windowTo: to } });
    try {
      const remote = await this.provider.listCharges(from, to);
      const local = await this.prisma.payment.findMany({ where: { provider: this.provider.name, createdAt: { gte: from, lt: to } } });

      const findings: Finding[] = [];
      let healed = 0;
      const byRef = new Map(local.filter((p) => p.providerRef).map((p) => [p.providerRef as string, p]));
      const remoteRefs = new Set(remote.map((c) => c.paymentRef));

      for (const charge of remote) {
        const mine = byRef.get(charge.paymentRef) ?? (await this.findOutsideWindow(charge.paymentRef));
        if (!mine) {
          const f = missingLocally(charge);
          if (f) findings.push(f);
          continue;
        }
        for (const f of compareOne(mine as LocalPayment, charge)) {
          if (f.healable) {
            await this.events.ingest(
              this.provider.name,
              { id: `recon:${charge.paymentRef}:succeeded`, type: "payment.succeeded", paymentRef: charge.paymentRef, amountMinor: charge.amountMinor, currency: charge.currency, occurredAt: new Date() },
              { processNow: true }
            );
            healed++;
            this.logger.warn(`payments.healed ref=${charge.paymentRef}: a webhook was missed; applied from the provider listing`);
          } else {
            findings.push(f);
          }
        }
      }

      for (const p of local) {
        if (p.status === "succeeded" && p.providerRef && !remoteRefs.has(p.providerRef)) findings.push(missingAtProvider(p));
        const stale = staleCreated(p, now);
        if (stale) findings.push(stale);
      }
      // Ledger check on fresh state (healing may have just written entries).
      const fresh = await this.prisma.payment.findMany({ where: { id: { in: local.map((p) => p.id) }, status: "succeeded" } });
      const freshLedger = await this.prisma.ledgerEntry.groupBy({ by: ["paymentId"], _sum: { amountMinor: true }, where: { paymentId: { in: fresh.map((p) => p.id) } } });
      const net = new Map(freshLedger.map((l) => [l.paymentId, l._sum.amountMinor ?? 0]));
      for (const p of fresh) {
        const f = ledgerFinding(p, net.get(p.id) ?? 0);
        if (f) findings.push(f);
      }

      const seen = new Set<string>();
      for (const f of findings) {
        await raiseIssue(this.prisma, f, run.id);
        seen.add(fingerprint(f.kind, f.providerRef ?? f.paymentId ?? "unknown"));
      }
      // Issues of a self-clearing kind that no longer reproduce are resolved; others wait for a person.
      const open = await this.prisma.reconciliationIssue.findMany({ where: { status: "open" } });
      const clear = open.filter((i) => SELF_CLEARING.has(i.kind as never) && !seen.has(i.fingerprint)).map((i) => i.id);
      if (clear.length) {
        await this.prisma.reconciliationIssue.updateMany({ where: { id: { in: clear } }, data: { status: "resolved", resolvedAt: new Date() } });
      }

      const openCount = await this.prisma.reconciliationIssue.count({ where: { status: "open" } });
      const done = await this.prisma.reconciliationRun.update({
        where: { id: run.id },
        data: { finishedAt: new Date(), checked: remote.length + local.length, healed, issueCount: openCount }
      });
      if (openCount > 0) {
        this.logger.error(`payments.reconciliation_issues open=${openCount} run=${run.id}`);
      }
      return done;
    } catch (error) {
      await this.prisma.reconciliationRun.update({ where: { id: run.id }, data: { finishedAt: new Date(), error: (error as Error).message.slice(0, 500) } });
      throw error;
    }
  }

  /** A charge created inside the window may belong to a payment row created just outside it (clock skew). */
  private findOutsideWindow(ref: string) {
    return this.provider ? this.prisma.payment.findUnique({ where: { provider_providerRef: { provider: this.provider.name, providerRef: ref } } }) : null;
  }

  async summary(now = new Date()) {
    const runs = await this.prisma.reconciliationRun.findMany({ orderBy: { startedAt: "desc" }, take: 60 });
    const openIssues = await this.prisma.reconciliationIssue.findMany({ where: { status: "open" }, orderBy: { firstSeenAt: "asc" }, take: 100 });
    return {
      cleanStreakDays: cleanStreakDays(runs, now),
      lastRun: runs[0] ?? null,
      openIssueCount: openIssues.length,
      openIssues,
      recentRuns: runs.slice(0, 14)
    };
  }

  async resolve(id: string, note?: string) {
    const issue = await this.prisma.reconciliationIssue.findUnique({ where: { id } });
    if (!issue) return null;
    return this.prisma.reconciliationIssue.update({
      where: { id },
      data: { status: "resolved", resolvedAt: new Date(), detail: note ? `${issue.detail} | resolved: ${note}`.slice(0, 500) : issue.detail }
    });
  }
}
