import { Global, Module } from "@nestjs/common";
import { CommsService } from "./comms.service";
import { OrderNotifications } from "./order-notifications.subscriber";

@Global()
@Module({ providers: [CommsService, OrderNotifications], exports: [CommsService] })
export class CommsModule {}
