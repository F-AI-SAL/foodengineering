import { Controller, Get, HttpCode, Post, Query } from "@nestjs/common";
import { Authorize } from "../policy";
import { PrismaService } from "../prisma/prisma.service";
import { JobQueueService } from "./job-queue.service";

const FILTERS: Record<string, string[]> = { queued: ["queued", "sending"], failed: ["failed"], sent: ["sent"] };

/**
 * The admin Notifications page's data source (it used to be served by the standalone notifications service).
 * Backed by MessageLog and the job queue. Recipients are masked: this page is for health, not for reading customer data.
 */
@Controller("notifications")
export class NotificationsStatusController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: JobQueueService
  ) {}

  @Get("status")
  @Authorize("ops:read")
  async status(@Query("status") status?: string) {
    const where = status && FILTERS[status] ? { status: { in: FILTERS[status] } } : {};
    const [groups, latest] = await Promise.all([
      this.prisma.messageLog.groupBy({ by: ["status"], _count: { _all: true } }),
      this.prisma.messageLog.findMany({ where, orderBy: { createdAt: "desc" }, take: 50 })
    ]);
    const count = (names: string[]) => groups.filter((g) => names.includes(g.status)).reduce((n, g) => n + g._count._all, 0);
    return {
      providers: {
        email: (process.env.EMAIL_PROVIDER ?? "none").toLowerCase(),
        whatsapp: (process.env.WHATSAPP_PROVIDER ?? "none").toLowerCase()
      },
      counts: { queued: count(FILTERS.queued), failed: count(FILTERS.failed), sent: count(FILTERS.sent) },
      latest: latest.map((m) => ({
        id: m.id,
        channel: m.channel,
        status: m.status,
        attempts: m.attempts,
        scheduledAt: m.createdAt.toISOString(),
        createdAt: m.createdAt.toISOString(),
        sentAt: m.sentAt?.toISOString() ?? null,
        lastError: m.error ?? null
      }))
    };
  }

  @Post("retry")
  @Authorize("ops:manage")
  @HttpCode(200)
  async retry() {
    return { requeued: await this.queue.retryDead() };
  }
}
