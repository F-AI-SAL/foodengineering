import { Body, Controller, Get, Post } from "@nestjs/common";
import { IsOptional, IsString, MaxLength } from "class-validator";
import { Authorize } from "../policy";
import { JobQueueService } from "./job-queue.service";

class RetryDeadDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  type?: string;
}

@Controller({ path: "ops", version: "1" })
export class OpsController {
  constructor(private readonly queue: JobQueueService) {}

  /** Queue depth, oldest waiting job, dead jobs and outbox lag. Staff dashboards and monitors read this. */
  @Get("queues")
  @Authorize("ops:read")
  queues() {
    return this.queue.stats();
  }

  /** Re-queue dead jobs after the cause is fixed. */
  @Post("jobs/retry-dead")
  @Authorize("ops:manage")
  async retryDead(@Body() dto: RetryDeadDto) {
    return { requeued: await this.queue.retryDead(dto.type) };
  }
}
