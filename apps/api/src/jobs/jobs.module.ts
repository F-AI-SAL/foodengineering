import { NotificationsStatusController } from "./notifications-status.controller";
import { Global, Module } from "@nestjs/common";
import { JobQueueService } from "./job-queue.service";
import { JobRegistry } from "./job-registry";
import { JobWorker } from "./job-worker.service";
import { JobsMaintenance } from "./jobs-maintenance.service";
import { OpsController } from "./ops.controller";

@Global()
@Module({
  controllers: [OpsController, NotificationsStatusController],
  providers: [JobQueueService, JobRegistry, JobWorker, JobsMaintenance],
  exports: [JobQueueService, JobRegistry, JobWorker]
})
export class JobsModule {}
