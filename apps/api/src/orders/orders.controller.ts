import { Body, Controller, Get, Patch, Param, Post, Query, UseGuards } from "@nestjs/common";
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
  create(@Body() dto: CreateOrderDto) {
    return this.ordersService.create(dto);
  }

  @Patch(":id/status")
  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.OWNER)
  updateStatus(@Param("id") id: string, @Body() dto: UpdateOrderStatusDto) {
    return this.ordersService.updateStatus(id, dto);
  }

  @Patch(":id/assign")
  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.OWNER)
  assignRider(@Param("id") id: string, @Body() dto: AssignRiderDto) {
    return this.ordersService.assignRider(id, dto);
  }
}
