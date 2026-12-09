import { escapeHtml, formatMoney, renderOrderMessage } from "./templates";
import { parseCommsMode } from "./comms.service";

describe("order message templates", () => {
  const base = { event: "order.status_changed" as const, orderId: "abcdef12-3456", customerName: "Ana" };

  it("renders notified statuses and stays silent on internal ones", () => {
    const m = renderOrderMessage({ ...base, status: "confirmed", totalMinor: 2348, currency: "USD" });
    expect(m?.subject).toBe("Order #abcdef12: confirmed");
    expect(m?.text).toBe("Hi Ana, Your order is confirmed. Order #abcdef12. Total: $23.48.");
    expect(renderOrderMessage({ ...base, status: "on_delivery" })?.subject).toBe("Order #abcdef12: on delivery");
    expect(renderOrderMessage({ ...base, status: "preparing" })).toBeNull();
    expect(renderOrderMessage({ ...base, status: "ready" })).toBeNull();
  });

  it("works without a name or total, and escapes html", () => {
    expect(renderOrderMessage({ ...base, customerName: undefined, status: "delivered" })?.text).toBe("Your order was delivered. Enjoy! Order #abcdef12.");
    const m = renderOrderMessage({ ...base, customerName: "<b>x</b>", status: "cancelled" });
    expect(m?.html).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(escapeHtml(`a&b"c'd`)).toBe("a&amp;b&quot;c&#39;d");
  });

  it("formats zero-decimal currencies and survives an invalid code", () => {
    expect(formatMoney(500, "JPY")).toBe("¥500");
    expect(formatMoney(5, "not-a-currency")).toBe("5 not-a-currency");
  });
});

describe("parseCommsMode", () => {
  it("is remote unless inprocess is asked for", () => {
    expect(parseCommsMode(undefined)).toBe("remote");
    expect(parseCommsMode("nonsense")).toBe("remote");
    expect(parseCommsMode(" InProcess ")).toBe("inprocess");
  });
});
