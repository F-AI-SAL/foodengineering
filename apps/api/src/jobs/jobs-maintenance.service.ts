import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Cron } from "@nestjs/schedule";
import { PrismaService } from "../prisma/prisma.service";
import { JobQueueService } from "./job-queue.service";
import { backgroundEnabled } from "./process-role";

@Injectable()
export class JobsMaintenance {
  private readonly logger = new Logger(JobsMaintenance.name);

  constructor(
    private readonly queue: JobQueueService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService
  ) {}

  @Cron("40 3 * * *")
  async purge() {
    if (!backgroundEnabled()) {
      return;
    }
    const days = Number(this.config.get<string>("JOB_RETENTION_DAYS") ?? 14) || 14;
    const jobs = await this.queue.purge(new Date(Date.now() - days * 86_400_000));
    const logs = await this.prisma.messageLog.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - 90 * 86_400_000) } } });
    if (jobs || logs.count) this.logger.log(`jobs.purged jobs=${jobs} messageLogs=${logs.count}`);
  }
}
