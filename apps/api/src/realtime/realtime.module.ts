import { Global, Module } from "@nestjs/common";
import { ChannelService } from "./channel.service";
import { RealtimeBus } from "./realtime-bus.service";
import { RealtimeHub } from "./realtime-hub.service";
import { RealtimeController } from "./realtime.controller";
import { RealtimePublisher } from "./realtime.publisher";
import { TicketService } from "./ticket.service";

@Global()
@Module({
  controllers: [RealtimeController],
  providers: [TicketService, ChannelService, RealtimeBus, RealtimeHub, RealtimePublisher],
  exports: [RealtimePublisher, ChannelService]
})
export class RealtimeModule {}
