import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";

export interface DispatchedEvent {
  id: bigint;
  type: string;
  aggregateType: string;
  aggregateId: string;
  payload: Record<string, any>;
}

/** Runs inside the relay's transaction. Its writes (e.g. enqueueing jobs) commit together with "event dispatched". */
export type OutboxSubscriber = (event: DispatchedEvent, tx: Prisma.TransactionClient) => Promise<void>;

@Injectable()
export class OutboxSubscribers {
  private readonly byType = new Map<string, { name: string; fn: OutboxSubscriber }[]>();

  /** `name` identifies the subscriber in job dedupe keys (`outbox:<eventId>:<name>`). */
  subscribe(type: string, name: string, fn: OutboxSubscriber): void {
    const list = this.byType.get(type) ?? [];
    if (list.some((s) => s.name === name)) {
      throw new Error(`Subscriber "${name}" already registered for "${type}".`);
    }
    list.push({ name, fn });
    this.byType.set(type, list);
  }

  for(type: string) {
    return this.byType.get(type) ?? [];
  }
}

export const outboxDedupeKey = (event: Pick<DispatchedEvent, "id">, subscriber: string, suffix = "") =>
  `outbox:${event.id}:${subscriber}${suffix ? `:${suffix}` : ""}`;
