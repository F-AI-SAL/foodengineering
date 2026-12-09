import { Module } from "@nestjs/common";
import { PricingModule } from "../pricing/pricing.module";
import { CheckoutController } from "./checkout.controller";
import { QuoteService } from "./quote.service";

@Module({
  imports: [PricingModule],
  controllers: [CheckoutController],
  providers: [QuoteService]
})
export class CheckoutModule {}
