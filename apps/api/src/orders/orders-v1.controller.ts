import { Body, Controller, Headers, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { Idempotent } from "../idempotency";
import { Authorize } from "../policy";
import type { JwtPayload } from "../auth/jwt.strategy";
import { CreateOrderFromQuoteDto } from "../checkout/dto/checkout.dto";
import { OrdersService } from "./orders.service";

/**
 * Server-authoritative order creation: the client sends a quote id, never amounts or identity.
 * Identity comes from the session; the Idempotency-Key header is required so a retry cannot double-order.
 */
@Controller({ path: "orders", version: "1" })
export class OrdersV1Controller {
  constructor(private readonly orders: OrdersService) {}

  @Post()
  @Authorize("order:create")
  @Idempotent({ required: true })
  create(
    @Body() dto: CreateOrderFromQuoteDto,
    @Headers("idempotency-key") idempotencyKey: string,
    @Req() req: Request & { user: JwtPayload }
  ) {
    return this.orders.createFromQuote(dto.quoteId, req.user, idempotencyKey);
  }
}
