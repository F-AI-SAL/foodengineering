import { POLICY, PolicyAction, evaluate } from "./policy.engine";

describe("policy engine", () => {
  it("denies when there is no actor", () => {
    expect(evaluate(undefined, "auth:session")).toBe("deny");
  });

  it("lets every role act on its own session", () => {
    for (const role of ["owner", "admin", "manager", "support", "rider", "customer"]) {
      expect(evaluate({ id: "u", role }, "auth:session")).toBe("allow");
    }
  });

  it("unknown roles are denied", () => {
    expect(evaluate({ id: "u", role: "intern" }, "auth:session")).toBe("deny");
  });

  describe("order:read (ownership)", () => {
    const order = { id: "o1", customerId: "c1" };

    it("allows staff on any order", () => {
      for (const role of ["owner", "admin", "manager", "support"]) {
        expect(evaluate({ id: "s", role }, "order:read", order)).toBe("allow");
      }
    });

    it("allows a customer on their own order only", () => {
      expect(evaluate({ id: "c1", role: "customer" }, "order:read", order)).toBe("allow");
      expect(evaluate({ id: "c2", role: "customer" }, "order:read", order)).toBe("not_found");
    });

    it("hides the resource (not_found) when no resource is supplied for a non-staff role", () => {
      expect(evaluate({ id: "c1", role: "customer" }, "order:read")).toBe("not_found");
    });

    it("never lets riders read arbitrary orders", () => {
      expect(evaluate({ id: "r1", role: "rider" }, "order:read", order)).toBe("not_found");
    });
  });

  it("every action defines at least one role", () => {
    for (const action of Object.keys(POLICY) as PolicyAction[]) {
      expect(POLICY[action].roles.length).toBeGreaterThan(0);
    }
  });
});
