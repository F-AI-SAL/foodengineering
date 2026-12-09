import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "crypto";
import { PrismaService } from "../prisma/prisma.service";
import { RealtimeBus } from "./realtime-bus.service";

type Db = PrismaService | Prisma.TransactionClient;

/**
 * The only way application code pushes to browsers. Pass the transaction client of the change being announced: the push
 * is then delivered if and only if that change commits. Payloads must be small and contain no personal data beyond what
 * every subscriber of the channel may see.
 */
@Injectable()
export class RealtimePublisher {
  constructor(private readonly bus: RealtimeBus) {}

  publish(db: Db, channel: string, event: string, data: unknown): Promise<void> {
    return this.bus.publish(db, { event, channel, data, ts: Date.now(), id: randomUUID() });
  }
}
