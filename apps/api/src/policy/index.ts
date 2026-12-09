// Public API of the policy module. Nothing outside this directory may import from ./internal.
export { PolicyModule } from "./policy.module";
export { PolicyService } from "./internal/policy.service";
export { PolicyGuard } from "./internal/policy.guard";
export { RouteAuditService } from "./internal/route-audit.service";
export { Authorize } from "./internal/authorize.decorator";
export type { PolicyAction, Actor, Decision } from "./internal/policy.engine";
