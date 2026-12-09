import { Logger, Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { OrdersModule } from "../orders/orders.module";
import { PaymentEventsService } from "./payment-events.service";
import { PaymentWebhookController } from "./payment-webhook.controller";
import { PaymentsController } from "./payments.controller";
import { PaymentsService } from "./payments.service";
import { PAYMENT_PROVIDER } from "./payments.tokens";
import { buildProvider } from "./providers/provider.factory";
import { ReconciliationService } from "./reconciliation.service";

@Module({
  imports: [OrdersModule],
  controllers: [PaymentsController, PaymentWebhookController],
  providers: [
    { provide: PAYMENT_PROVIDER, inject: [ConfigService], useFactory: (config: ConfigService) => buildProvider(config, new Logger("Payments")) },
    PaymentEventsService,
    PaymentsService,
    ReconciliationService
  ]
})
export class PaymentsModule {}
