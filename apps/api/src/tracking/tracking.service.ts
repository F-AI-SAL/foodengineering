import { ForbiddenException, Injectable, NotFoundException, ConflictException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { RealtimePublisher, channels, isStaff } from "../realtime";
import { TrackingUpdateDto } from "./dto/tracking.dto";

const TERMINAL = new Set(["delivered", "cancelled"]);

@Injectable()
export class TrackingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimePublisher
  ) {}

  /**
   * The only write path for location. The rider must be the order's assigned rider (staff may correct it), the order
   * must still be live, and what is pushed is exactly what was stored.
   */
  async record(actor: { id: string; role: string }, dto: TrackingUpdateDto) {
    const order = await this.prisma.order.findUnique({
      where: { id: dto.orderId },
      select: { status: true, assignedRiderId: true }
    });
    if (!order) throw new NotFoundException("Order not found");
    let riderId: string | null = order.assignedRiderId;
    if (!isStaff(actor.role)) {
      const rider = await this.prisma.riderProfile.findUnique({ where: { userId: actor.id }, select: { id: true } });
      if (!rider || rider.id !== order.assignedRiderId) throw new NotFoundException("Order not found");
      riderId = rider.id;
    }
    if (TERMINAL.has(order.status)) throw new ConflictException({ statusCode: 409, message: "The order is already finished.", error: "Conflict", code: "order_finished" });
    if (!riderId && !isStaff(actor.role)) throw new ForbiddenException();

    return this.prisma.$transaction(async (tx) => {
      const row = await tx.trackingUpdate.create({
        data: { orderId: dto.orderId, riderId, status: order.status as never, lat: dto.lat, lng: dto.lng }
      });
      await this.realtime.publish(tx, channels.order(dto.orderId), "tracking.update", {
        orderId: dto.orderId,
        lat: row.lat,
        lng: row.lng,
        status: order.status,
        at: row.createdAt.toISOString()
      });
      return { id: row.id, at: row.createdAt };
    });
  }
}
