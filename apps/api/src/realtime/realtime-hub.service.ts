import { HttpAdapterHost } from "@nestjs/core";
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { IncomingMessage } from "http";
import type { Duplex } from "stream";
import { WebSocket, WebSocketServer } from "ws";
import { randomUUID } from "crypto";
import { ChannelService } from "./channel.service";
import { Subject, formatChannel, parseChannel } from "./channels";
import { MAX_BAD_FRAMES, MAX_FRAME_BYTES, MAX_SUBSCRIPTIONS_PER_SOCKET, ServerEvent, encodeEvent, parseClientFrame } from "./protocol";
import { RealtimeBus } from "./realtime-bus.service";
import { TicketService } from "./ticket.service";

interface Conn {
  id: string;
  ws: WebSocket;
  subject: Subject;
  channels: Set<string>;
  alive: boolean;
  badFrames: number;
  openedAt: number;
  maxAgeTimer?: NodeJS.Timeout;
  /** Serialises frames per socket: subscribe/unsubscribe results arrive in the order they were sent. */
  queue: Promise<void>;
}

/** Origins allowed to open a socket: the same allowlist as CORS. No Origin header (non-browser clients) is allowed; tickets still apply. */
export function originAllowed(origin: string | undefined, allowlist: string[]): boolean {
  if (!origin) return true;
  return allowlist.includes(origin);
}

const num = (v: string | undefined, fallback: number) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : fallback);

/**
 * The socket edge. It authenticates the upgrade with a single-use ticket, checks Origin, enforces limits, and delivers
 * events published through Postgres NOTIFY to the sockets subscribed to each channel. It holds no business logic and
 * accepts no business writes.
 */
@Injectable()
export class RealtimeHub implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(RealtimeHub.name);
  private wss?: WebSocketServer;
  private readonly conns = new Set<Conn>();
  private readonly byChannel = new Map<string, Set<Conn>>();
  private heartbeat?: NodeJS.Timeout;
  private path = "/ws";
  private origins: string[] = [];
  private maxConnections = 2000;
  private maxPerSubject = 5;
  private maxAgeSeconds = 3600;
  delivered = 0;
  rejected = 0;
  slowConsumersDropped = 0;

  constructor(
    private readonly adapterHost: HttpAdapterHost,
    private readonly config: ConfigService,
    private readonly tickets: TicketService,
    private readonly channelsSvc: ChannelService,
    private readonly bus: RealtimeBus
  ) {}

  private setting(key: string): string | undefined {
    return this.config.get<string>(key) ?? process.env[key];
  }

  async onApplicationBootstrap() {
    const server = this.adapterHost.httpAdapter?.getHttpServer?.();
    if (!server) return; // worker process: no HTTP server, no sockets
    this.path = this.setting("WS_PATH") ?? "/ws";
    this.origins = (this.setting("CORS_ORIGIN") ?? "").split(",").map((o) => o.trim()).filter(Boolean);
    this.maxConnections = num(this.setting("REALTIME_MAX_CONNECTIONS"), 2000);
    this.maxPerSubject = num(this.setting("REALTIME_MAX_CONNECTIONS_PER_USER"), 5);
    this.maxAgeSeconds = num(this.setting("REALTIME_MAX_CONNECTION_SECONDS"), 3600);

    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
    server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      void this.upgrade(req, socket, head).catch((error) => {
        this.logger.error(`realtime.upgrade_failed: ${(error as Error).message}`);
        this.reject(socket, 500, "Internal Server Error");
      });
    });
    this.bus.onEvent((event) => this.deliver(event));
    this.bus.onResync(() => this.broadcastResync());
    await this.bus.start();
    this.heartbeat = setInterval(() => this.sweep(), 25_000);
    this.heartbeat.unref?.();
  }

  async onModuleDestroy() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.conns.forEach((c) => {
      if (c.maxAgeTimer) clearTimeout(c.maxAgeTimer);
      c.ws.terminate();
    });
    this.conns.clear();
    this.byChannel.clear();
    await new Promise<void>((resolve) => (this.wss ? this.wss.close(() => resolve()) : resolve()));
  }

  private reject(socket: Duplex, status: number, text: string) {
    this.rejected++;
    if (!socket.destroyed) {
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    }
  }

  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on("error", () => undefined);
    const url = new URL(req.url ?? "/", "http://placeholder");
    if (url.pathname !== this.path) return this.reject(socket, 404, "Not Found");
    if (!originAllowed(req.headers.origin, this.origins)) return this.reject(socket, 403, "Forbidden");
    if (this.conns.size >= this.maxConnections) return this.reject(socket, 503, "Service Unavailable");
    const ticket = url.searchParams.get("ticket");
    const subject = ticket ? await this.tickets.redeem(ticket) : null;
    if (!subject) return this.reject(socket, 401, "Unauthorized");
    if (subject.id && [...this.conns].filter((c) => c.subject.id === subject.id).length >= this.maxPerSubject) {
      return this.reject(socket, 429, "Too Many Requests");
    }
    this.wss!.handleUpgrade(req, socket, head, (ws) => this.accept(ws, subject));
  }

  private accept(ws: WebSocket, subject: Subject) {
    const conn: Conn = { id: randomUUID(), ws, subject, channels: new Set(), alive: true, badFrames: 0, openedAt: Date.now(), queue: Promise.resolve() };
    this.conns.add(conn);
    conn.maxAgeTimer = setTimeout(() => ws.close(4001, "reauthenticate"), this.maxAgeSeconds * 1000);
    conn.maxAgeTimer.unref?.();
    ws.on("pong", () => (conn.alive = true));
    ws.on("close", () => this.drop(conn));
    ws.on("error", () => this.drop(conn));
    ws.on("message", (data, isBinary) => {
      conn.alive = true;
      if (isBinary) return this.bad(conn, "bad_frame");
      conn.queue = conn.queue.then(() => this.onFrame(conn, Buffer.isBuffer(data) ? data.toString("utf8") : Buffer.concat(data as Buffer[]).toString("utf8"))).catch((e) => this.logger.error(`realtime.frame_failed: ${(e as Error).message}`));
    });
    this.send(conn, { type: "ready", connectionId: conn.id, authenticated: subject.id !== null });
  }

  private async onFrame(conn: Conn, raw: string) {
    const parsed = parseClientFrame(raw);
    if (!parsed.ok) return this.bad(conn, parsed.code);
    const { frame } = parsed;
    if (frame.type === "pong") return;
    const channel = parseChannel(frame.channel);
    if (!channel) return this.bad(conn, "bad_channel", frame.channel);
    const name = formatChannel(channel);
    if (frame.type === "unsubscribe") {
      this.unsubscribe(conn, name);
      return this.send(conn, { type: "unsubscribed", channel: name });
    }
    if (conn.channels.has(name)) return this.send(conn, { type: "subscribed", channel: name });
    if (conn.channels.size >= MAX_SUBSCRIPTIONS_PER_SOCKET) return this.send(conn, { type: "error", code: "too_many_subscriptions", channel: name });
    const decision = await this.channelsSvc.authorize(conn.subject, channel);
    if (decision !== "allow") return this.send(conn, { type: "error", code: decision === "deny" ? "forbidden" : "not_found", channel: name });
    if (conn.ws.readyState !== WebSocket.OPEN) return;
    this.subscribe(conn, name);
    this.send(conn, { type: "subscribed", channel: name });
    for (const event of await this.channelsSvc.snapshot(channel)) this.sendEvent(conn, event);
  }

  private bad(conn: Conn, code: string, channel?: string) {
    conn.badFrames++;
    this.send(conn, { type: "error", code, ...(channel ? { channel: channel.slice(0, 64) } : {}) });
    if (conn.badFrames >= MAX_BAD_FRAMES) conn.ws.close(1008, "too many invalid frames");
  }

  private subscribe(conn: Conn, name: string) {
    conn.channels.add(name);
    const set = this.byChannel.get(name) ?? new Set<Conn>();
    set.add(conn);
    this.byChannel.set(name, set);
  }

  private unsubscribe(conn: Conn, name: string) {
    conn.channels.delete(name);
    const set = this.byChannel.get(name);
    if (set) {
      set.delete(conn);
      if (!set.size) this.byChannel.delete(name);
    }
  }

  private drop(conn: Conn) {
    if (!this.conns.delete(conn)) return;
    if (conn.maxAgeTimer) clearTimeout(conn.maxAgeTimer);
    [...conn.channels].forEach((name) => this.unsubscribe(conn, name));
  }

  private send(conn: Conn, message: Record<string, unknown>) {
    if (conn.ws.readyState === WebSocket.OPEN) conn.ws.send(JSON.stringify(message));
  }

  private sendEvent(conn: Conn, event: ServerEvent) {
    if (conn.ws.readyState !== WebSocket.OPEN) return;
    // A client that stopped reading must not make us buffer without bound.
    if (conn.ws.bufferedAmount > 1_000_000) {
      this.slowConsumersDropped++;
      conn.ws.terminate();
      return;
    }
    conn.ws.send(encodeEvent(event));
    this.delivered++;
  }

  private deliver(event: ServerEvent) {
    this.byChannel.get(event.channel)?.forEach((conn) => this.sendEvent(conn, event));
  }

  private broadcastResync() {
    this.conns.forEach((conn) => this.send(conn, { type: "resync" }));
  }

  private sweep() {
    this.conns.forEach((conn) => {
      if (!conn.alive) return conn.ws.terminate();
      conn.alive = false;
      conn.ws.ping();
    });
  }

  stats() {
    const byKind: Record<string, number> = {};
    this.byChannel.forEach((set, name) => {
      const kind = name.split(":")[0];
      byKind[kind] = (byKind[kind] ?? 0) + set.size;
    });
    return {
      connections: this.conns.size,
      authenticated: [...this.conns].filter((c) => c.subject.id !== null).length,
      subscriptionsByKind: byKind,
      delivered: this.delivered,
      rejectedUpgrades: this.rejected,
      slowConsumersDropped: this.slowConsumersDropped,
      bus: { listening: this.bus.listening, channel: this.bus.channelName, reconnects: this.bus.reconnects, received: this.bus.received }
    };
  }
}
