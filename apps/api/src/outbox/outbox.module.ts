import { Global, Module } from "@nestjs/common";
import { OutboxRelay } from "./outbox-relay.service";
import { OutboxService } from "./outbox.service";
import { OutboxSubscribers } from "./outbox-subscribers";

@Global()
@Module({ providers: [OutboxService, OutboxSubscribers, OutboxRelay], exports: [OutboxService, OutboxSubscribers, OutboxRelay] })
export class OutboxModule {}
