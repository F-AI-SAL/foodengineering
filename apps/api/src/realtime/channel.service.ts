import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PrismaService } from "../prisma/prisma.service";
import { OrderFacts, ParsedChannel, Subject, SubscribeDecision, decideSubscribe } from "./channels";
import { ServerEvent } from "./protocol";
import { randomUUID } from "crypto";

export interface Snapshot {
  event: string;
  data: unknown;
}

/** Looks up the facts the pure decision needs. Authorization lives in the API, next to the data, not in the socket layer. */
@Injectable()
export class ChannelService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService
  ) {}

  async orderFacts(channel: ParsedChannel): Promise<OrderFacts | null> {
    let orderId: string | undefined;
    if (channel.kind === "order") {
      orderId = channel.id;
    } else if (channel.kind === "chat") {
      orderId = (await this.prisma.chatThread.findUnique({ where: { id: channel.id }, select: { orderId: true } }))?.orderId;
    }
    if (!orderId) return null;
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { customerId: true, assignedRiderId: true }
    });
    if (!order) return null;
    const rider = order.assignedRiderId
      ? await this.prisma.riderProfile.findUnique({ where: { id: order.assignedRiderId }, select: { userId: true } })
      : null;
    return { customerId: order.customerId, riderUserId: rider?.userId ?? null };
  }

  async authorize(subject: Subject, channel: ParsedChannel): Promise<SubscribeDecision> {
    const needsOrder = channel.kind === "order" || channel.kind === "chat";
    const facts = needsOrder ? await this.orderFacts(channel) : null;
    const publicOrderTracking = (this.config.get<string>("REALTIME_PUBLIC_ORDER_TRACKING") ?? process.env.REALTIME_PUBLIC_ORDER_TRACKING ?? "off").toLowerCase() === "on";
    return decideSubscribe(subject, channel, facts, { publicOrderTracking });
  }

  /** Current state for a freshly subscribed channel, so a client that connects late (or reconnects) is not blank. */
  async snapshot(channel: ParsedChannel): Promise<ServerEvent[]> {
    if (channel.kind !== "order") return [];
    const channelName = `order:${channel.id}`;
    const [order, latest] = await Promise.all([
      this.prisma.order.findUnique({ where: { id: channel.id }, select: { status: true } }),
      this.prisma.trackingUpdate.findFirst({ where: { orderId: channel.id }, orderBy: { createdAt: "desc" } })
    ]);
    const out: ServerEvent[] = [];
    const base = { channel: channelName, ts: Date.now() };
    if (order) out.push({ ...base, id: randomUUID(), event: "order.status", data: { orderId: channel.id, status: order.status } });
    if (latest) {
      out.push({
        ...base,
        id: randomUUID(),
        event: "tracking.update",
        data: { orderId: channel.id, lat: latest.lat, lng: latest.lng, status: latest.status ?? undefined, at: latest.createdAt.toISOString() }
      });
    }
    return out;
  }
}
