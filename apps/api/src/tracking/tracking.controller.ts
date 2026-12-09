import { Body, Controller, HttpCode, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { Authorize } from "../policy";
import { TrackingUpdateDto } from "./dto/tracking.dto";
import { TrackingService } from "./tracking.service";

@Controller({ version: "1" })
export class TrackingController {
  constructor(private readonly tracking: TrackingService) {}

  @Post("tracking/updates")
  @Authorize("tracking:write")
  @HttpCode(201)
  record(@Body() dto: TrackingUpdateDto, @Req() req: Request & { user: { sub: string; role: string } }) {
    return this.tracking.record({ id: req.user.sub, role: req.user.role }, dto);
  }
}
