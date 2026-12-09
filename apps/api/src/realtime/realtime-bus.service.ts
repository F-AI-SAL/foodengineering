import { Injectable, Logger, OnModuleDestroy } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma } from "@prisma/client";
import { Client } from "pg";
import { PrismaService } from "../prisma/prisma.service";
import { ServerEvent, encodeEvent } from "./protocol";

type Db = PrismaService | Prisma.TransactionClient;

/** `?schema=` is a Prisma-ism that `pg` does not understand. */
export function pgConnectionString(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  url.searchParams.delete("schema");
  return url.toString();
}

/**
 * NOTIFY channels are per database, not per schema. Include the schema so parallel test schemas (and any second
 * environment sharing a database) never hear each other.
 */
export function notifyChannelName(databaseUrl: string): string {
  const schema = new URL(databaseUrl).searchParams.get("schema") ?? "public";
  return `realtime_${schema.toLowerCase().replace(/[^a-z0-9_]/g, "_")}`.slice(0, 63);
}

/**
 * Cross-instance fan-out on Postgres LISTEN/NOTIFY, so no Redis is needed yet. Publishing with the caller's transaction
 * client makes the event part of that transaction: Postgres delivers a NOTIFY only if the transaction commits.
 */
@Injectable()
export class RealtimeBus implements OnModuleDestroy {
  private readonly logger = new Logger(RealtimeBus.name);
  readonly channelName: string;
  private readonly connectionString: string;
  private client?: Client;
  private handlers: ((event: ServerEvent) => void)[] = [];
  private resyncHandlers: (() => void)[] = [];
  private stopping = false;
  private connectedOnce = false;
  private retryTimer?: NodeJS.Timeout;
  private retryMs = 1000;
  listening = false;
  reconnects = 0;
  received = 0;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService
  ) {
    const databaseUrl = config.get<string>("DATABASE_URL") ?? process.env.DATABASE_URL ?? "";
    this.channelName = databaseUrl ? notifyChannelName(databaseUrl) : "realtime_public";
    this.connectionString = databaseUrl ? pgConnectionString(databaseUrl) : "";
  }

  async publish(db: Db, event: ServerEvent): Promise<void> {
    await db.$executeRaw`SELECT pg_notify(${this.channelName}, ${encodeEvent(event)})`;
  }

  onEvent(handler: (event: ServerEvent) => void) {
    this.handlers.push(handler);
  }

  /** Called after a lost LISTEN connection is re-established: events may have been missed in the gap. */
  onResync(handler: () => void) {
    this.resyncHandlers.push(handler);
  }

  async start(): Promise<void> {
    if (this.client || this.stopping || !this.connectionString) return;
    await this.connect();
  }

  private async connect(): Promise<void> {
    const client = new Client({ connectionString: this.connectionString });
    client.on("notification", (n) => {
      if (n.channel !== this.channelName || !n.payload) return;
      try {
        const event = JSON.parse(n.payload) as ServerEvent;
        this.received++;
        this.handlers.forEach((h) => h(event));
      } catch {
        this.logger.warn("realtime.bad_notification: ignored a payload that is not JSON");
      }
    });
    const lost = (reason: string) => {
      if (this.client !== client) return;
      this.client = undefined;
      this.listening = false;
      client.removeAllListeners();
      client.end().catch(() => undefined);
      if (!this.stopping) {
        this.logger.error(`realtime.bus_disconnected: ${reason}; retrying in ${this.retryMs}ms`);
        this.retryTimer = setTimeout(() => void this.connect().catch(() => undefined), this.retryMs);
        this.retryTimer.unref?.();
        this.retryMs = Math.min(this.retryMs * 2, 30_000);
      }
    };
    client.on("error", (e) => lost(e.message));
    client.on("end", () => lost("connection ended"));
    this.client = client;
    try {
      await client.connect();
      await client.query(`LISTEN ${this.channelName}`);
    } catch (error) {
      lost((error as Error).message);
      return;
    }
    this.listening = true;
    this.retryMs = 1000;
    if (this.connectedOnce) {
      this.reconnects++;
      this.resyncHandlers.forEach((h) => h());
    }
    this.connectedOnce = true;
  }

  async onModuleDestroy() {
    this.stopping = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    const client = this.client;
    this.client = undefined;
    this.listening = false;
    client?.removeAllListeners();
    await client?.end().catch(() => undefined);
  }
}
