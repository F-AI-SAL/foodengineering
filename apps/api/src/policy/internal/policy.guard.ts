import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Reflector } from "@nestjs/core";
import { IS_PUBLIC_KEY } from "../../auth/public.decorator";
import { ROLES_KEY } from "../../roles/roles.decorator";
import { UserRole } from "../../common/enums/user-role.enum";
import { AUTHORIZE_KEY } from "./authorize.decorator";
import { PolicyAction, evaluate } from "./policy.engine";

export type PolicyMode = "off" | "audit" | "enforce";

export function parsePolicyMode(raw: string | undefined): PolicyMode {
  const value = (raw ?? "audit").toLowerCase();
  if (value === "off" || value === "audit" || value === "enforce") {
    return value;
  }
  throw new Error(`POLICY_MODE must be off, audit or enforce (got "${raw}").`);
}

export type RouteDeclaration = "public" | "authorize" | "roles" | "undeclared";

/**
 * Deny-by-default authorization, evaluated after authentication:
 *  - @Public() routes pass.
 *  - @Authorize(action) routes are checked against the central matrix.
 *  - legacy @Roles() routes are adapted (same decision RolesGuard makes), until migrated.
 *  - anything else is "undeclared" and denied.
 * In "audit" mode denials are logged but allowed, so the rollout can be reviewed before enforcing.
 */
@Injectable()
export class PolicyGuard implements CanActivate {
  private readonly logger = new Logger("Policy");
  private readonly mode: PolicyMode;

  constructor(
    private readonly reflector: Reflector,
    config: ConfigService
  ) {
    this.mode = parsePolicyMode(config.get<string>("POLICY_MODE"));
  }

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== "http" || this.mode === "off") {
      return true;
    }

    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets)) {
      return true;
    }

    const request = context.switchToHttp().getRequest<{ user?: { sub?: string; role?: string }; method: string; originalUrl?: string; url: string }>();
    const user = request.user;
    const actor = user?.sub ? { id: user.sub, role: user.role ?? "" } : undefined;

    const action = this.reflector.getAllAndOverride<PolicyAction | undefined>(AUTHORIZE_KEY, targets);
    const roles = this.reflector.getAllAndOverride<UserRole[] | undefined>(ROLES_KEY, targets);

    let reason: string | null = null;
    if (!actor) {
      reason = "unauthenticated";
    } else if (action) {
      if (evaluate(actor, action) !== "allow") {
        reason = `action ${action} not permitted for role ${actor.role || "none"}`;
      }
    } else if (roles && roles.length > 0) {
      if (!roles.includes(actor.role as UserRole)) {
        reason = `role ${actor.role || "none"} not in [${roles.join(",")}]`;
      }
    } else {
      reason = "route has no @Public, @Authorize or @Roles declaration";
    }

    if (reason === null) {
      return true;
    }

    this.logger.warn(`policy.${this.mode === "enforce" ? "denied" : "would_deny"} ${request.method} ${request.originalUrl ?? request.url}: ${reason}`);
    if (this.mode === "audit") {
      return true;
    }
    throw new ForbiddenException();
  }
}
