import { ConflictException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { CreateOrderDto } from "./dto/create-order.dto";
import { UpdateOrderStatusDto } from "./dto/update-order-status.dto";
import { AssignRiderDto } from "./dto/assign-rider.dto";
import { PaginationQuery } from "../common/dto/pagination.dto";
import { buildPaginatedResult, normalizePagination } from "../common/pagination";
import { OrderStatus } from "../common/enums/order-status.enum";
import { Money, fromMinor } from "../money/money";
import { MoneyService } from "../money/money.service";
import { OrderStateMode, allowedFrom, checkTransition, parseOrderStateMode } from "./state/order-state";

export interface OrderActor {
  type: "user" | "customer" | "system";
  id?: string;
}

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);
  private readonly stateMode: OrderStateMode;

  constructor(
    private readonly prisma: PrismaService,
    private readonly money: MoneyService,
    config: ConfigService
  ) {
    this.stateMode = parseOrderStateMode(config.get<string>("ORDER_STATE_MODE"));
  }

  async findAll(query: PaginationQuery) {
    const { page, pageSize, skip, take } = normalizePagination(query);
    const [data, total] = await Promise.all([
      this.prisma.order.findMany({
        include: {
          items: true
        },
        orderBy: { createdAt: "desc" },
        skip,
        take
      }),
      this.prisma.order.count()
    ]);

    return buildPaginatedResult(data, total, page, pageSize);
  }

  async create(dto: CreateOrderDto, idempotencyKey?: string) {
    // Integer arithmetic: the decimal total is derived from the minor-unit sum, never from float addition.
    const lines = dto.items.map((item) => ({ item, ...this.money.orderItem(item.price, item.quantity) }));
    const totalMinor = lines.reduce((acc, line) => acc.add(Money.of(line.lineTotalMinor, this.money.currency)), Money.zero(this.money.currency));
    const total = fromMinor(totalMinor.minor, this.money.currency);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const order = await tx.order.create({
          data: {
            customerId: dto.customerId,
            deliveryAddress: dto.deliveryAddress,
            total,
            subtotal: total,
            ...this.money.orderFromTotal(total),
            idempotencyKey: idempotencyKey ?? null,
            items: {
              create: lines.map(({ item, unitPriceMinor, lineTotalMinor }) => ({
                name: item.name,
                quantity: item.quantity,
                price: item.price,
                unitPriceMinor,
                lineTotalMinor
              }))
            }
          },
          include: { items: true }
        });
        await tx.orderEvent.create({
          data: { orderId: order.id, fromStatus: null, toStatus: order.status, actorType: "customer", actorId: dto.customerId, reason: "created" }
        });
        return order;
      });
    } catch (error) {
      // Backstop for the idempotency interceptor (disabled, or the response was lost): same customer + key = same order.
      if (idempotencyKey && error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        const existing = await this.prisma.order.findUnique({
          where: { customerId_idempotencyKey: { customerId: dto.customerId, idempotencyKey } },
          include: { items: true }
        });
        if (existing) {
          return existing;
        }
      }
      throw error;
    }
  }

  /**
   * Moves an order to a new status. The write is conditional on the status we validated against, so two concurrent
   * transitions cannot both succeed, and the audit event is written in the same transaction.
   * ORDER_STATE_MODE=warn logs illegal transitions but allows them (rollout); enforce rejects with 409 and the allowed list.
   */
  async updateStatus(id: string, dto: UpdateOrderStatusDto, actor: OrderActor = { type: "system" }) {
    const order = await this.prisma.order.findUnique({ where: { id } });
    if (!order) {
      throw new NotFoundException("Order not found");
    }
    const from = order.status as OrderStatus;
    const verdict = checkTransition(from, dto.status, order);
    if (!verdict.ok) {
      if (this.stateMode === "enforce") {
        throw new ConflictException({ statusCode: 409, message: verdict.reason, error: "Conflict", allowed: verdict.allowed });
      }
      this.logger.warn(`order.illegal_transition order=${id} ${from}->${dto.status}: ${verdict.reason}`);
    }

    await this.prisma.$transaction(async (tx) => {
      const moved = await tx.order.updateMany({ where: { id, status: order.status }, data: { status: dto.status } });
      if (moved.count !== 1) {
        const current = await tx.order.findUnique({ where: { id }, select: { status: true } });
        throw new ConflictException({
          statusCode: 409,
          message: "The order status changed while processing this request. Reload and try again.",
          error: "Conflict",
          allowed: current ? allowedFrom(current.status as OrderStatus) : []
        });
      }
      await tx.orderEvent.create({
        data: {
          orderId: id,
          fromStatus: order.status,
          toStatus: dto.status,
          actorType: actor.type,
          actorId: actor.id ?? null,
          reason: dto.reason ?? (verdict.ok ? null : `warn: ${verdict.reason}`)
        }
      });
    });
    return this.prisma.order.findUniqueOrThrow({ where: { id } });
  }

  async events(id: string) {
    await this.ensureExists(id);
    const rows = await this.prisma.orderEvent.findMany({ where: { orderId: id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    // BigInt ids are not JSON-serializable.
    return rows.map((row) => ({ ...row, id: row.id.toString() }));
  }

  async assignRider(id: string, dto: AssignRiderDto) {
    await this.ensureExists(id);
    return this.prisma.order.update({
      where: { id },
      data: { assignedRiderId: dto.riderId ?? null }
    });
  }

  private async ensureExists(id: string) {
    const order = await this.prisma.order.findUnique({ where: { id }, select: { id: true } });
    if (!order) {
      throw new NotFoundException("Order not found");
    }
  }
}
