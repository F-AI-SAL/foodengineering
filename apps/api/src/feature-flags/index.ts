// Public API of the feature-flags module. Nothing outside this directory may import from ./internal.
export { FeatureFlagsModule } from "./feature-flags.module";
export { FeatureFlagsService } from "./internal/feature-flags.service";
export { RequireFlag } from "./internal/require-flag.guard";
export type { FlagKey } from "./internal/flag-definitions";
