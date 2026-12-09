import { OrderStatus } from "../../common/enums/order-status.enum";

/**
 * Legal order status transitions. "ready -> delivered" covers pickup orders. Cancellation is allowed until
 * the order is delivered (including a failed delivery while on_delivery). Terminal states have no exits.
 */
export const TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  [OrderStatus.PENDING]: [OrderStatus.CONFIRMED, OrderStatus.CANCELLED],
  [OrderStatus.CONFIRMED]: [OrderStatus.PREPARING, OrderStatus.CANCELLED],
  [OrderStatus.PREPARING]: [OrderStatus.READY, OrderStatus.CANCELLED],
  [OrderStatus.READY]: [OrderStatus.ON_DELIVERY, OrderStatus.DELIVERED, OrderStatus.CANCELLED],
  [OrderStatus.ON_DELIVERY]: [OrderStatus.DELIVERED, OrderStatus.CANCELLED],
  [OrderStatus.DELIVERED]: [],
  [OrderStatus.CANCELLED]: []
};

export type TransitionVerdict = { ok: true } | { ok: false; reason: string; allowed: OrderStatus[] };

export function allowedFrom(status: OrderStatus): OrderStatus[] {
  return [...TRANSITIONS[status]];
}

export function checkTransition(from: OrderStatus, to: OrderStatus, order: { assignedRiderId: string | null }): TransitionVerdict {
  const allowed = allowedFrom(from);
  if (!allowed.includes(to)) {
    return { ok: false, reason: `Cannot move an order from ${from} to ${to}.`, allowed };
  }
  if (to === OrderStatus.ON_DELIVERY && !order.assignedRiderId) {
    return { ok: false, reason: "A rider must be assigned before the order goes out for delivery.", allowed };
  }
  return { ok: true };
}

export type OrderStateMode = "warn" | "enforce";

export function parseOrderStateMode(raw: string | undefined): OrderStateMode {
  const value = (raw ?? "warn").toLowerCase();
  if (value === "warn" || value === "enforce") {
    return value;
  }
  throw new Error(`ORDER_STATE_MODE must be warn or enforce (got "${raw}").`);
}
