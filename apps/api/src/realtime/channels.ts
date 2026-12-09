/** Channel names and who may listen to them. Pure: no I/O, so it is unit-tested to a coverage gate. */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ParsedChannel =
  | { kind: "menu" }
  | { kind: "staff-orders" }
  | { kind: "order"; id: string }
  | { kind: "chat"; id: string };

export const channels = {
  menu: "menu",
  staffOrders: "staff:orders",
  order: (orderId: string) => `order:${orderId}`,
  chat: (threadId: string) => `chat:${threadId}`
} as const;

export function parseChannel(name: unknown): ParsedChannel | null {
  if (typeof name !== "string" || name.length > 64) return null;
  if (name === "menu") return { kind: "menu" };
  if (name === "staff:orders") return { kind: "staff-orders" };
  const [prefix, id, ...rest] = name.split(":");
  if (rest.length || !id || !UUID.test(id)) return null;
  if (prefix === "order") return { kind: "order", id: id.toLowerCase() };
  if (prefix === "chat") return { kind: "chat", id: id.toLowerCase() };
  return null;
}

export function formatChannel(channel: ParsedChannel): string {
  switch (channel.kind) {
    case "menu":
      return channels.menu;
    case "staff-orders":
      return channels.staffOrders;
    case "order":
      return channels.order(channel.id);
    case "chat":
      return channels.chat(channel.id);
  }
}

export interface Subject {
  /** Null for an anonymous visitor (a ticket can be issued without signing in, for public channels only). */
  id: string | null;
  role: string | null;
}

/** What the database says about the order behind an `order:` or `chat:` channel. */
export interface OrderFacts {
  customerId: string;
  /** User id of the rider assigned to the order, if any. */
  riderUserId: string | null;
}

export type SubscribeDecision = "allow" | "deny" | "not_found";

const STAFF = new Set(["owner", "admin", "manager", "support"]);
export const isStaff = (role: string | null) => role !== null && STAFF.has(role);

/**
 * `not_found` hides the existence of someone else's order or thread, the same convention as the HTTP policy layer.
 * Anonymous visitors only ever get the public menu, plus order tracking when the deployment explicitly opts into
 * "the order id is the secret" (REALTIME_PUBLIC_ORDER_TRACKING=on).
 */
export function decideSubscribe(
  subject: Subject,
  channel: ParsedChannel,
  order: OrderFacts | null,
  opts: { publicOrderTracking: boolean }
): SubscribeDecision {
  switch (channel.kind) {
    case "menu":
      return "allow";
    case "staff-orders":
      return isStaff(subject.role) ? "allow" : "deny";
    case "order":
    case "chat": {
      if (!order) return "not_found";
      if (isStaff(subject.role)) return "allow";
      if (subject.id === null) {
        return channel.kind === "order" && opts.publicOrderTracking ? "allow" : "deny";
      }
      if (subject.id === order.customerId) return "allow";
      if (channel.kind === "order" && subject.role === "rider" && order.riderUserId === subject.id) return "allow";
      return "not_found";
    }
  }
}
