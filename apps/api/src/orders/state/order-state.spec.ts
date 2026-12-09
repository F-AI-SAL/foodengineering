import { OrderStatus } from "../../common/enums/order-status.enum";
import { TRANSITIONS, allowedFrom, checkTransition, parseOrderStateMode } from "./order-state";

const ALL = Object.values(OrderStatus);

describe("order state machine", () => {
  it("defines an entry for every status", () => {
    expect(Object.keys(TRANSITIONS).sort()).toEqual([...ALL].sort());
  });

  // Generated: every ordered pair of statuses is checked against the table.
  describe.each(ALL)("from %s", (from) => {
    it.each(ALL)("to %s", (to) => {
      const expected = TRANSITIONS[from].includes(to);
      const verdict = checkTransition(from, to, { assignedRiderId: "rider-1" });
      expect(verdict.ok).toBe(expected);
      if (!verdict.ok) {
        expect(verdict.allowed).toEqual(allowedFrom(from));
      }
    });
  });

  it("never allows leaving a terminal state or staying in place", () => {
    for (const status of [OrderStatus.DELIVERED, OrderStatus.CANCELLED]) {
      expect(allowedFrom(status)).toEqual([]);
    }
    for (const status of ALL) {
      expect(TRANSITIONS[status]).not.toContain(status);
    }
  });

  it("every non-terminal status can reach a terminal one", () => {
    const reachesTerminal = (status: OrderStatus, seen = new Set<OrderStatus>()): boolean => {
      if (TRANSITIONS[status].length === 0) return true;
      if (seen.has(status)) return false;
      seen.add(status);
      return TRANSITIONS[status].some((next) => reachesTerminal(next, seen));
    };
    ALL.forEach((status) => expect(reachesTerminal(status)).toBe(true));
  });

  it("requires an assigned rider to go out for delivery", () => {
    const noRider = checkTransition(OrderStatus.READY, OrderStatus.ON_DELIVERY, { assignedRiderId: null });
    expect(noRider.ok).toBe(false);
    expect(checkTransition(OrderStatus.READY, OrderStatus.ON_DELIVERY, { assignedRiderId: "r1" }).ok).toBe(true);
    // Pickup orders do not need a rider.
    expect(checkTransition(OrderStatus.READY, OrderStatus.DELIVERED, { assignedRiderId: null }).ok).toBe(true);
  });

  it("parses the mode", () => {
    expect(parseOrderStateMode(undefined)).toBe("warn");
    expect(parseOrderStateMode("ENFORCE")).toBe("enforce");
    expect(() => parseOrderStateMode("strict")).toThrow();
  });
});
