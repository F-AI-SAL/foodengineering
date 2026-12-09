import { Body, Controller, Get, Headers, Patch, Param, Post, Query, Req, UseGuards } from "@nestjs/common";
import { OrdersService } from "./orders.service";
import { CreateOrderDto } from "./dto/create-order.dto";
import { UpdateOrderStatusDto } from "./dto/update-order-status.dto";
import { AssignRiderDto } from "./dto/assign-rider.dto";
import { Roles } from "../roles/roles.decorator";
import { RolesGuard } from "../roles/roles.guard";
import { UserRole } from "../common/enums/user-role.enum";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { Public } from "../auth/public.decorator";
import { PaginationQuery } from "../common/dto/pagination.dto";
import { RequireFlag } from "../feature-flags";
import { PublicWriteRateLimit } from "../security/rate-limit";
import { Idempotent } from "../idempotency";
import type { Request } from "express";

@Controller("orders")
@UseGuards(JwtAuthGuard, RolesGuard)
export class OrdersController {
  constructor(private readonly ordersService: OrdersService) {}

  @Get()
  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.OWNER)
  findAll(@Query() query: PaginationQuery) {
    return this.ordersService.findAll(query);
  }

  @Post()
  @Public()
  @PublicWriteRateLimit()
  @RequireFlag("orders.public_enabled")
  @Idempotent()
  create(@Body() dto: CreateOrderDto, @Headers("idempotency-key") idempotencyKey?: string) {
    return this.ordersService.create(dto, idempotencyKey);
  }

  @Patch(":id/status")
  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.OWNER)
  updateStatus(@Param("id") id: string, @Body() dto: UpdateOrderStatusDto, @Req() req: Request & { user?: { sub?: string } }) {
    return this.ordersService.updateStatus(id, dto, { type: "user", id: req.user?.sub });
  }

  @Get(":id/events")
  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.OWNER)
  events(@Param("id") id: string) {
    return this.ordersService.events(id);
  }

  @Patch(":id/assign")
  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.OWNER)
  assignRider(@Param("id") id: string, @Body() dto: AssignRiderDto) {
    return this.ordersService.assignRider(id, dto);
  }
}
