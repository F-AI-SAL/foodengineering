import "reflect-metadata";
import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
import { UpdateFeatureFlagDto } from "./update-feature-flag.dto";

// Mirrors the global pipe's transform options (enableImplicitConversion: true).
const errorsFor = (plain: Record<string, unknown>) =>
  validateSync(plainToInstance(UpdateFeatureFlagDto, plain, { enableImplicitConversion: true }), {
    whitelist: true,
    forbidNonWhitelisted: true
  });

describe("UpdateFeatureFlagDto", () => {
  it("accepts valid input", () => {
    expect(errorsFor({ enabled: false, rolloutPercent: 25, reason: "incident" })).toHaveLength(0);
    expect(errorsFor({})).toHaveLength(0);
  });

  it('rejects the string "false" instead of coercing it to true', () => {
    expect(errorsFor({ enabled: "false" })).not.toHaveLength(0);
  });

  it("rejects numeric strings and out-of-range percentages", () => {
    expect(errorsFor({ rolloutPercent: "50" })).not.toHaveLength(0);
    expect(errorsFor({ rolloutPercent: 101 })).not.toHaveLength(0);
    expect(errorsFor({ rolloutPercent: -1 })).not.toHaveLength(0);
    expect(errorsFor({ rolloutPercent: 10.5 })).not.toHaveLength(0);
  });

  it("rejects unknown properties and overlong reasons", () => {
    expect(errorsFor({ enabled: true, extra: 1 })).not.toHaveLength(0);
    expect(errorsFor({ reason: "x".repeat(201) })).not.toHaveLength(0);
  });
});
