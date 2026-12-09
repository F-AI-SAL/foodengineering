import { Body, Controller, Post, UseGuards } from "@nestjs/common";
import { PricingService } from "./pricing.service";
import { Roles } from "../roles/roles.decorator";
import { RolesGuard } from "../roles/roles.guard";
import { UserRole } from "../common/enums/user-role.enum";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { PricePreviewDto } from "./dto/price-preview.dto";

@Controller("pricing")
@UseGuards(JwtAuthGuard, RolesGuard)
export class PricingController {
  constructor(private readonly pricingService: PricingService) {}

  @Post("preview")
  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.OWNER)
  preview(@Body() payload: PricePreviewDto) {
    return this.pricingService.priceOrder({
      customerId: payload.customerId,
      subtotal: payload.subtotal,
      deliveryFee: payload.deliveryFee,
      itemCount: payload.itemCount,
      channel: payload.channel ?? "web",
      segmentIds: payload.segmentIds ?? [],
      couponCode: payload.couponCode
    });
  }
}
