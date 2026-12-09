import { ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Actor, Decision, PolicyAction, evaluate } from "./policy.engine";

@Injectable()
export class PolicyService {
  decide(actor: Actor | undefined, action: PolicyAction, resource?: unknown): Decision {
    return evaluate(actor, action, resource);
  }

  /** For resource-level checks inside services (the guard can only check role-level actions). */
  assert(actor: Actor | undefined, action: PolicyAction, resource?: unknown): void {
    const decision = this.decide(actor, action, resource);
    if (decision === "not_found") {
      throw new NotFoundException();
    }
    if (decision === "deny") {
      throw new ForbiddenException();
    }
  }
}
