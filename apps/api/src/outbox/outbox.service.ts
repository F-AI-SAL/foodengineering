import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";

export interface OutboxInput {
  type: string;
  aggregateType: string;
  aggregateId: string;
  payload: Record<string, unknown>;
}

type Db = PrismaService | Prisma.TransactionClient;

@Injectable()
export class OutboxService {
  /**
   * Record a domain event. Call it with the SAME transaction client that changes the state, so the event exists
   * if and only if the change committed. Never call a provider or another service from the request path instead.
   */
  async emit(db: Db, input: OutboxInput): Promise<void> {
    await db.outboxEvent.create({
      data: { type: input.type, aggregateType: input.aggregateType, aggregateId: input.aggregateId, payload: input.payload as Prisma.InputJsonValue }
    });
  }
}
