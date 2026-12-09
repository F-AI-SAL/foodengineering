import { Controller, Get, HttpCode, Post, Req, UseGuards } from "@nestjs/common";
import type { Request } from "express";
import { OptionalJwtAuthGuard } from "../auth/optional-jwt.guard";
import { Public } from "../auth/public.decorator";
import type { JwtPayload } from "../auth/jwt.strategy";
import { Authorize } from "../policy";
import { PublicWriteRateLimit } from "../security/rate-limit";
import { RealtimeHub } from "./realtime-hub.service";
import { TicketService } from "./ticket.service";

@Controller({ version: "1" })
export class RealtimeController {
  constructor(
    private readonly tickets: TicketService,
    private readonly hub: RealtimeHub
  ) {}

  /**
   * A single-use ticket for opening the WebSocket. Signed-in callers get a ticket bound to their identity; anyone else
   * gets an anonymous one that can only ever listen to public channels. The response is not readable cross-origin
   * except by our own web origin (CORS), so there is nothing for a third-party page to steal.
   */
  @Post("realtime/tickets")
  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @PublicWriteRateLimit()
  @HttpCode(200)
  issue(@Req() req: Request & { user?: JwtPayload | null }) {
    const user = req.user;
    return this.tickets.issue({ id: user?.sub ?? null, role: user ? String(user.role) : null, sessionId: user?.sid ?? null });
  }

  @Get("ops/realtime")
  @Authorize("ops:read")
  stats() {
    return this.hub.stats();
  }
}
