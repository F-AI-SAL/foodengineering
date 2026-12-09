import { Body, Controller, Post, Req, UseGuards } from "@nestjs/common";
import type { Request } from "express";
import { Public } from "../auth/public.decorator";
import { OptionalJwtAuthGuard } from "../auth/optional-jwt.guard";
import { PublicWriteRateLimit } from "../security/rate-limit";
import { CreateQuoteDto } from "./dto/checkout.dto";
import { QuoteService } from "./quote.service";

@Controller({ path: "checkout", version: "1" })
export class CheckoutController {
  constructor(private readonly quotes: QuoteService) {}

  /** Public and throttled. A signed-in customer gets a quote bound to them (first-order and per-user offers apply). */
  @Post("quotes")
  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @PublicWriteRateLimit()
  create(@Body() dto: CreateQuoteDto, @Req() req: Request & { user?: { sub: string } | null }) {
    return this.quotes.create(dto, req.user);
  }
}
