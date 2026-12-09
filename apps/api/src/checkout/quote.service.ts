import { Injectable, UnprocessableEntityException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma } from "@prisma/client";
import { createHash } from "crypto";
import { canonicalJson } from "../idempotency/idempotency.service";
import { Money, MAX_COLUMN_MINOR, fromMinor, toMinor } from "../money/money";
import { MoneyService } from "../money/money.service";
import { PRICING_VERSION } from "../pricing/pricing.core";
import { PricingService } from "../pricing/pricing.service";
import { PrismaService } from "../prisma/prisma.service";
import { CreateQuoteDto } from "./dto/checkout.dto";

export interface QuoteLine {
  menuItemId: string;
  name: string;
  quantity: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
}

export interface QuoteApplied {
  sourceType: "promotion" | "coupon";
  sourceId: string;
  amountMinor: number;
  freeDelivery: boolean;
}

export interface QuoteResult {
  lines: QuoteLine[];
  applied: QuoteApplied[];
  couponApplied: boolean;
}

export interface QuoteView extends QuoteResult {
  id: string;
  expiresAt: Date;
  currency: string;
  pricingVersion: number;
  subtotalMinor: number;
  deliveryMinor: number;
  discountMinor: number;
  totalMinor: number;
}

const toNumber = (minor: number, currency: string) => Number(fromMinor(minor, currency));

/** Spreads a discount cap over entries in order, like the engine's own safety cap, so the parts always add up to the total. */
export function capApplied(entries: QuoteApplied[], cap: number): QuoteApplied[] {
  let remaining = cap;
  return entries.map((entry) => {
    const amountMinor = Math.min(entry.amountMinor, Math.max(remaining, 0));
    remaining -= amountMinor;
    return { ...entry, amountMinor };
  });
}

@Injectable()
export class QuoteService {
  private readonly ttlMs: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly money: MoneyService,
    private readonly pricing: PricingService,
    config: ConfigService
  ) {
    const seconds = Number.parseInt(config.get<string>("QUOTE_TTL_SECONDS") ?? "", 10);
    this.ttlMs = (Number.isFinite(seconds) && seconds > 0 ? seconds : 600) * 1000;
  }

  /** Prices a cart on the server from the catalogue. The client contributes item ids, quantities and a coupon code only. */
  async create(dto: CreateQuoteDto, user?: { sub: string } | null): Promise<QuoteView> {
    const currency = this.money.currency;

    const quantities = new Map<string, number>();
    for (const item of dto.items) {
      quantities.set(item.menuItemId, (quantities.get(item.menuItemId) ?? 0) + item.quantity);
    }
    if ([...quantities.values()].some((quantity) => quantity > 50)) {
      throw new UnprocessableEntityException({ statusCode: 422, message: "At most 50 of one item per order.", error: "Unprocessable Entity", code: "quantity_limit" });
    }

    const rows = await this.prisma.menuItem.findMany({ where: { id: { in: [...quantities.keys()] } } });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const unavailable = [...quantities.keys()].filter((id) => !byId.get(id)?.available);
    if (unavailable.length > 0) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        message: "Some items are unknown or unavailable.",
        error: "Unprocessable Entity",
        code: "items_unavailable",
        unavailable
      });
    }

    const lines: QuoteLine[] = [...quantities.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([menuItemId, quantity]) => {
        const row = byId.get(menuItemId)!;
        const unitPriceMinor = row.priceMinor ?? this.money.minor(row.price);
        return { menuItemId, name: row.name, quantity, unitPriceMinor, lineTotalMinor: unitPriceMinor * quantity };
      });

    const subtotal = lines.reduce((sum, line) => sum.add(Money.of(line.lineTotalMinor, currency)), Money.zero(currency));
    const deliveryMinor = dto.fulfilment.type === "delivery" ? await this.pricing.deliveryFeeMinor() : 0;
    if (subtotal.minor + deliveryMinor > MAX_COLUMN_MINOR) {
      throw new UnprocessableEntityException({ statusCode: 422, message: "Order is too large.", error: "Unprocessable Entity", code: "order_too_large" });
    }

    const couponCode = dto.couponCode?.trim() || undefined;
    const now = new Date();
    const priced = await this.pricing.priceOrder({
      customerId: user?.sub ?? null,
      subtotal: toNumber(subtotal.minor, currency),
      deliveryFee: toNumber(deliveryMinor, currency),
      itemCount: lines.reduce((sum, line) => sum + line.quantity, 0),
      channel: "web",
      // No segment membership resolver exists yet, so segment-targeted offers do not apply to quotes.
      segmentIds: [],
      couponCode,
      now
    });

    const chargedDeliveryMinor = toMinor(priced.deliveryFee, currency);
    const rawApplied: QuoteApplied[] = priced.applied
      .filter((entry) => entry.amount > 0 || entry.freeDelivery)
      .map((entry) => ({
        sourceType: entry.sourceType,
        sourceId: entry.sourceId,
        amountMinor: Math.max(toMinor(entry.amount, currency), 0),
        freeDelivery: Boolean(entry.freeDelivery)
      }));
    // A discount can never exceed what is being charged; this also keeps total = subtotal + delivery - discount.
    const applied = capApplied(rawApplied, subtotal.minor + chargedDeliveryMinor);
    const discountMinor = applied.reduce((sum, entry) => sum + entry.amountMinor, 0);
    const totalMinor = subtotal.minor + chargedDeliveryMinor - discountMinor;

    const result: QuoteResult = {
      lines,
      applied,
      couponApplied: applied.some((entry) => entry.sourceType === "coupon")
    };
    const expiresAt = new Date(now.getTime() + this.ttlMs);
    const input = {
      items: lines.map((line) => ({ menuItemId: line.menuItemId, quantity: line.quantity })),
      fulfilment: dto.fulfilment,
      couponCode: couponCode ?? null
    };

    const quote = await this.prisma.quote.create({
      data: {
        customerId: user?.sub ?? null,
        locationId: dto.fulfilment.locationId ?? null,
        inputHash: createHash("sha256").update(canonicalJson({ scope: user?.sub ?? "guest", ...input })).digest("hex"),
        inputJson: input as unknown as Prisma.InputJsonValue,
        resultJson: result as unknown as Prisma.InputJsonValue,
        pricingVersion: PRICING_VERSION,
        currency,
        subtotalMinor: subtotal.minor,
        deliveryMinor: chargedDeliveryMinor,
        discountMinor,
        totalMinor,
        expiresAt
      }
    });

    return {
      id: quote.id,
      expiresAt,
      currency,
      pricingVersion: PRICING_VERSION,
      subtotalMinor: subtotal.minor,
      deliveryMinor: chargedDeliveryMinor,
      discountMinor,
      totalMinor,
      ...result
    };
  }
}
