export interface OrderMessageInput {
  event: "order.created" | "order.status_changed";
  status: string;
  orderId: string;
  customerName?: string;
  totalMinor?: number;
  currency?: string;
}

export interface RenderedMessage {
  subject: string;
  text: string;
  html: string;
}

/** Only statuses with copy here notify the customer; preparing and ready stay silent to avoid noise. */
const STATUS_COPY: Record<string, string> = {
  pending: "We received your order.",
  confirmed: "Your order is confirmed.",
  on_delivery: "Your order is on its way.",
  delivered: "Your order was delivered. Enjoy!",
  cancelled: "Your order was cancelled."
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

export function formatMoney(minor: number, currency: string): string {
  try {
    const digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
    return new Intl.NumberFormat("en", { style: "currency", currency }).format(minor / 10 ** digits);
  } catch {
    return `${minor} ${currency}`;
  }
}

/** Returns null when the customer should not be notified for this event. Pure. */
export function renderOrderMessage(input: OrderMessageInput): RenderedMessage | null {
  const copy = STATUS_COPY[input.status];
  if (!copy) {
    return null;
  }
  const ref = input.orderId.slice(0, 8);
  const total = input.totalMinor !== undefined && input.currency ? ` Total: ${formatMoney(input.totalMinor, input.currency)}.` : "";
  const greeting = input.customerName ? `Hi ${input.customerName}, ` : "";
  const text = `${greeting}${copy} Order #${ref}.${total}`;
  const subject = `Order #${ref}: ${input.status.replace(/_/g, " ")}`;
  return { subject, text, html: `<p>${escapeHtml(text)}</p>` };
}
