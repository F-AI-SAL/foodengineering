import { ConflictException, GoneException, Injectable, Logger, NotFoundException, UnprocessableEntityException } from "@nestjs/common";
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
import { PRICING_VERSION } from "../pricing/pricing.core";
import { PricingAuthority, parsePricingAuthority } from "../pricing/pricing-authority";
import { PricingService } from "../pricing/pricing.service";
import { OutboxService } from "../outbox";
import { RealtimePublisher, channels } from "../realtime";
import type { QuoteApplied, QuoteLine } from "../checkout/quote.service";

/** A burst of orders queues for pooled connections: wait longer than Prisma's 2 s default before giving up. */
const TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 20_000 };

export interface OrderActor {
  type: "user" | "customer" | "system";
  id?: string;
}

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);
  private readonly stateMode: OrderStateMode;
  private readonly paymentsMode: string;
  private readonly pricingAuthority: PricingAuthority;

  constructor(
    private readonly prisma: PrismaService,
    private readonly money: MoneyService,
    private readonly pricing: PricingService,
    private readonly outbox: OutboxService,
    private readonly realtime: RealtimePublisher,
    config: ConfigService
  ) {
    this.stateMode = parseOrderStateMode(config.get<string>("ORDER_STATE_MODE"));
    this.paymentsMode = (config.get<string>("PAYMENTS_MODE") ?? "off").trim().toLowerCase();
    this.pricingAuthority = parsePricingAuthority(config.get<string>("PRICING_AUTHORITY"));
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

  /**
   * Legacy create (client-priced). PRICING_AUTHORITY controls who decides the price:
   * legacy = the client, shadow = the client but every difference from the catalogue is logged, enforce = the catalogue.
   */
  async create(dto: CreateOrderDto, idempotencyKey?: string) {
    const catalogue = this.pricingAuthority === "legacy" ? null : await this.resolveByName(dto);
    let deliveryFeeMinor = 0;
    if (catalogue) {
      deliveryFeeMinor = await this.pricing.deliveryFeeMinor();
      if (this.pricingAuthority === "shadow") {
        this.logShadowDiff(dto, catalogue, deliveryFeeMinor);
      } else if (catalogue.unresolved.length > 0) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          message: "Some items are not on the menu.",
          error: "Unprocessable Entity",
          code: "items_unresolved",
          unresolved: catalogue.unresolved
        });
      }
    }
    const enforced = this.pricingAuthority === "enforce" && catalogue !== null;

    // Integer arithmetic: the decimal total is derived from the minor-unit sum, never from float addition.
    const lines = dto.items.map((item, index) => {
      const server = enforced ? catalogue!.byIndex[index] : undefined;
      const price = server ? fromMinor(server.unitPriceMinor, this.money.currency) : item.price;
      return { item, menuItemId: server?.menuItemId ?? null, name: server?.name ?? item.name, price, ...this.money.orderItem(price, item.quantity) };
    });
    const itemsMinor = lines.reduce((acc, line) => acc.add(Money.of(line.lineTotalMinor, this.money.currency)), Money.zero(this.money.currency));
    const feeMinor = enforced ? deliveryFeeMinor : 0;
    const totalMinor = itemsMinor.add(Money.of(feeMinor, this.money.currency));
    const total = fromMinor(totalMinor.minor, this.money.currency);
    const subtotal = fromMinor(itemsMinor.minor, this.money.currency);
    const fee = fromMinor(feeMinor, this.money.currency);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const order = await tx.order.create({
          data: {
            customerId: dto.customerId,
            deliveryAddress: dto.deliveryAddress,
            total,
            subtotal,
            deliveryFee: fee,
            subtotalMinor: itemsMinor.minor,
            deliveryFeeMinor: feeMinor,
            discountTotalMinor: 0,
            totalMinor: totalMinor.minor,
            currency: this.money.currency,
            pricingVersion: enforced ? PRICING_VERSION : null,
            idempotencyKey: idempotencyKey ?? null,
            items: {
              create: lines.map(({ item, menuItemId, name, price, unitPriceMinor, lineTotalMinor }) => ({
                menuItemId,
                name,
                quantity: item.quantity,
                price,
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
        await this.emitCreated(tx, order);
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
   * Creates an order from a server-priced quote, in one transaction: consume the quote, re-check the catalogue,
   * redeem coupons atomically, write the order, its items, redemptions and first event. Any failure rolls all of it back,
   * including the quote consumption, so the customer can retry or re-quote.
   */
  async createFromQuote(quoteId: string, user: { sub: string }, idempotencyKey?: string) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const quote = await tx.quote.findUnique({ where: { id: quoteId } });
        // A quote bound to someone else looks exactly like a missing one.
        if (!quote || (quote.customerId && quote.customerId !== user.sub)) {
          throw new NotFoundException("Quote not found");
        }
        const now = new Date();
        const consumed = await tx.quote.updateMany({
          where: { id: quoteId, consumedAt: null, expiresAt: { gt: now }, OR: [{ customerId: null }, { customerId: user.sub }] },
          data: { consumedAt: now, customerId: user.sub }
        });
        if (consumed.count !== 1) {
          if (quote.consumedAt) {
            throw new ConflictException({ statusCode: 409, message: "This quote has already been used.", error: "Conflict", code: "quote_consumed" });
          }
          throw new GoneException({ statusCode: 410, message: "This quote has expired. Request a new one.", error: "Gone", code: "quote_expired" });
        }

        const result = quote.resultJson as unknown as { lines: QuoteLine[]; applied: QuoteApplied[] };
        const input = quote.inputJson as unknown as { fulfilment: { type: string; address?: string } };

        // The catalogue may have changed since the quote was issued.
        const menu = await tx.menuItem.findMany({ where: { id: { in: result.lines.map((line) => line.menuItemId) } } });
        const menuById = new Map(menu.map((row) => [row.id, row]));
        const stale = result.lines.some((line) => {
          const row = menuById.get(line.menuItemId);
          return !row || !row.available || (row.priceMinor ?? this.money.minor(row.price)) !== line.unitPriceMinor;
        });
        if (stale) {
          throw new ConflictException({ statusCode: 409, message: "Menu prices changed. Request a new quote.", error: "Conflict", code: "quote_stale" });
        }

        const redeemable = result.applied.filter((entry) => entry.amountMinor > 0 || entry.freeDelivery);
        for (const entry of redeemable.filter((e) => e.sourceType === "coupon")) {
          await this.redeemCoupon(tx, entry.sourceId, user.sub);
        }

        const currency = quote.currency;
        const order = await tx.order.create({
          data: {
            customerId: user.sub,
            deliveryAddress: input.fulfilment.type === "delivery" ? (input.fulfilment.address ?? "") : "Pickup",
            channel: "web",
            subtotal: fromMinor(quote.subtotalMinor, currency),
            deliveryFee: fromMinor(quote.deliveryMinor, currency),
            discountTotal: fromMinor(quote.discountMinor, currency),
            total: fromMinor(quote.totalMinor, currency),
            subtotalMinor: quote.subtotalMinor,
            deliveryFeeMinor: quote.deliveryMinor,
            discountTotalMinor: quote.discountMinor,
            totalMinor: quote.totalMinor,
            currency,
            quoteId: quote.id,
            pricingVersion: quote.pricingVersion,
            idempotencyKey: idempotencyKey ?? null,
            items: {
              create: result.lines.map((line) => ({
                menuItemId: line.menuItemId,
                name: line.name,
                quantity: line.quantity,
                price: fromMinor(line.unitPriceMinor, currency),
                unitPriceMinor: line.unitPriceMinor,
                lineTotalMinor: line.lineTotalMinor
              }))
            }
          },
          include: { items: true }
        });

        if (redeemable.length > 0) {
          await tx.redemption.createMany({
            data: redeemable.map((entry) => ({
              couponId: entry.sourceType === "coupon" ? entry.sourceId : null,
              promotionId: entry.sourceType === "promotion" ? entry.sourceId : null,
              orderId: order.id,
              userId: user.sub,
              quoteId: quote.id,
              discountAmount: fromMinor(entry.amountMinor, currency),
              discountAmountMinor: entry.amountMinor
            }))
          });
        }
        await tx.quote.update({ where: { id: quote.id }, data: { orderId: order.id } });
        await tx.orderEvent.create({
          data: { orderId: order.id, fromStatus: null, toStatus: order.status, actorType: "customer", actorId: user.sub, reason: "created" }
        });
        await this.emitCreated(tx, order);
        return order;
      }, TRANSACTION_OPTIONS);
    } catch (error) {
      // Backstop for the idempotency interceptor: same customer + key = same order.
      if (idempotencyKey && error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        const existing = await this.prisma.order.findUnique({
          where: { customerId_idempotencyKey: { customerId: user.sub, idempotencyKey } },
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
   * Counts one use of a coupon with conditional updates, so concurrent orders can never exceed the limits:
   * the WHERE clause is the check, and zero affected rows means the limit was already reached.
   */
  private async redeemCoupon(tx: Prisma.TransactionClient, couponId: string, userId: string) {
    const coupon = await tx.coupon.findUnique({ where: { id: couponId }, select: { perUserLimit: true } });
    const total = await tx.$executeRaw`
      UPDATE "Coupon" SET "redeemedCount" = "redeemedCount" + 1
      WHERE "id" = ${couponId} AND ("totalLimit" IS NULL OR "totalLimit" = 0 OR "redeemedCount" < "totalLimit")`;
    if (total !== 1) {
      throw new ConflictException({ statusCode: 409, message: "This coupon has been fully redeemed.", error: "Conflict", code: "coupon_exhausted" });
    }
    const limit = coupon?.perUserLimit && coupon.perUserLimit > 0 ? coupon.perUserLimit : 2147483647;
    const perUser = await tx.$executeRaw`
      INSERT INTO "CouponUsage" ("couponId", "userId", "count") VALUES (${couponId}, ${userId}, 1)
      ON CONFLICT ("couponId", "userId") DO UPDATE SET "count" = "CouponUsage"."count" + 1
      WHERE "CouponUsage"."count" < ${limit}`;
    if (perUser !== 1) {
      throw new ConflictException({ statusCode: 409, message: "You have already used this coupon the maximum number of times.", error: "Conflict", code: "coupon_user_limit" });
    }
  }

  /** Matches legacy item names to menu items. Names that match no item, or more than one, are unresolved. */
  private async resolveByName(dto: CreateOrderDto) {
    const names = [...new Set(dto.items.map((item) => item.name))];
    const rows = await this.prisma.menuItem.findMany({ where: { name: { in: names }, available: true } });
    const byName = new Map<string, typeof rows>();
    for (const row of rows) {
      byName.set(row.name, [...(byName.get(row.name) ?? []), row]);
    }
    const byIndex = dto.items.map((item) => {
      const matches = byName.get(item.name);
      if (!matches || matches.length !== 1) {
        return undefined;
      }
      const row = matches[0];
      return { menuItemId: row.id, name: row.name, unitPriceMinor: row.priceMinor ?? this.money.minor(row.price) };
    });
    const unresolved = dto.items.filter((_, index) => !byIndex[index]).map((item) => item.name);
    return { byIndex: byIndex as Array<{ menuItemId: string; name: string; unitPriceMinor: number }>, unresolved };
  }

  private logShadowDiff(
    dto: CreateOrderDto,
    catalogue: { byIndex: Array<{ menuItemId: string; name: string; unitPriceMinor: number } | undefined>; unresolved: string[] },
    deliveryFeeMinor: number
  ) {
    const diffs: Array<Record<string, unknown>> = [];
    dto.items.forEach((item, index) => {
      const server = catalogue.byIndex[index];
      if (!server) {
        diffs.push({ item: item.name, problem: "unresolved" });
        return;
      }
      const clientMinor = this.money.minor(item.price);
      if (clientMinor !== server.unitPriceMinor) {
        diffs.push({ item: item.name, clientUnitMinor: clientMinor, serverUnitMinor: server.unitPriceMinor });
      }
    });
    if (diffs.length > 0) {
      this.logger.warn(`order.pricing_shadow_diff customer=${dto.customerId} deliveryFeeMinor=${deliveryFeeMinor} ${JSON.stringify(diffs)}`);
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
    if (this.paymentsMode === "required" && dto.status === OrderStatus.CONFIRMED && order.paymentStatus === "unpaid") {
      throw new ConflictException({ statusCode: 409, message: "The order must be paid before it can be confirmed.", error: "Conflict", code: "payment_required" });
    }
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
      await this.outbox.emit(tx, {
        type: "order.status_changed",
        aggregateType: "order",
        aggregateId: id,
        payload: {
          orderId: id,
          customerId: order.customerId,
          fromStatus: order.status,
          toStatus: dto.status,
          totalMinor: order.totalMinor,
          currency: order.currency
        }
      });
      await this.announceStatus(tx, id, dto.status);
    });
    return this.prisma.order.findUniqueOrThrow({ where: { id } });
  }

  /** Delivered to browsers only if the surrounding transaction commits. Ids and the new status only. */
  private async announceStatus(tx: Prisma.TransactionClient, orderId: string, status: string) {
    await this.realtime.publish(tx, channels.order(orderId), "order.status", { orderId, status });
    await this.realtime.publish(tx, channels.staffOrders, "order.status", { orderId, status });
  }

  /** Same transaction as the order: the event exists if and only if the order was committed. */
  private emitCreated(tx: Prisma.TransactionClient, order: { id: string; customerId: string; status: string; totalMinor: number | null; currency: string }) {
    return this.outbox.emit(tx, {
      type: "order.created",
      aggregateType: "order",
      aggregateId: order.id,
      payload: { orderId: order.id, customerId: order.customerId, toStatus: order.status, totalMinor: order.totalMinor, currency: order.currency }
    }).then(() => this.announceStatus(tx, order.id, order.status));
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
