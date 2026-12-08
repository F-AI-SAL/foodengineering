import { FeatureFlagsController } from "./feature-flags.controller";

describe("FeatureFlagsController", () => {
  const flags = { list: jest.fn().mockResolvedValue([]), update: jest.fn().mockResolvedValue({}) };
  const controller = new FeatureFlagsController(flags as never);

  it("lists flags", async () => {
    await controller.list();
    expect(flags.list).toHaveBeenCalled();
  });

  it("passes the acting user id to update", async () => {
    await controller.update("orders.public_enabled", { enabled: false }, { user: { sub: "u1" } });
    expect(flags.update).toHaveBeenCalledWith("orders.public_enabled", { enabled: false }, "u1");
  });

  it("passes null when the user is unknown", async () => {
    await controller.update("orders.public_enabled", { enabled: false }, {});
    expect(flags.update).toHaveBeenLastCalledWith("orders.public_enabled", { enabled: false }, null);
  });
});
