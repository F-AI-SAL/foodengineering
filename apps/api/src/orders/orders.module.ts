import { Module } from "@nestjs/common";
import { PricingModule } from "../pricing/pricing.module";
import { OrdersService } from "./orders.service";
import { OrdersController } from "./orders.controller";
import { OrdersV1Controller } from "./orders-v1.controller";

@Module({
  imports: [PricingModule],
  controllers: [OrdersController, OrdersV1Controller],
  providers: [OrdersService],
  exports: [OrdersService]
})
export class OrdersModule {}
