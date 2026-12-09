import { UserRole } from "../../common/enums/user-role.enum";

export interface Actor {
  id: string;
  role: string;
}

export interface PolicyRule {
  /** Roles allowed unconditionally. */
  roles: readonly UserRole[];
  /** Other roles may still act on resources they own. Non-owners get "not_found" so ids cannot be enumerated. */
  owner?: (actor: Actor, resource: any) => boolean;
}

const ALL_ROLES = Object.values(UserRole);
const STAFF = [UserRole.OWNER, UserRole.ADMIN, UserRole.MANAGER, UserRole.SUPPORT] as const;

/**
 * Central action matrix. Pure data + functions only (no Nest imports) so it can be shared with the
 * realtime service later. Routes still using @Roles() are adapted by the guard until migrated.
 */
export const POLICY = {
  /** Any authenticated user acting on their own session (me, logout, MFA management, ws token). */
  "auth:session": { roles: ALL_ROLES },
  /** Placing an order for yourself (customers) or on a customer's behalf (staff); never anonymous. */
  "order:create": { roles: [UserRole.CUSTOMER, ...STAFF] },
  /** Staff see every order; a customer sees only their own. */
  /** Starting a payment for an order: its customer or staff (the service answers 404 for other customers' orders). */
  "payment:create": { roles: [UserRole.CUSTOMER, ...STAFF] },
  "payment:read": { roles: [UserRole.CUSTOMER, ...STAFF] },
  /** Moving money back. */
  "payment:refund": { roles: [UserRole.OWNER, UserRole.ADMIN] },
  /** Reconciliation results. */
  "payment:reconcile": { roles: [UserRole.OWNER, UserRole.ADMIN, UserRole.MANAGER] },
  /** Running reconciliation, resolving issues. */
  "payment:manage": { roles: [UserRole.OWNER, UserRole.ADMIN] },
  /** Queue depth and dead jobs: staff who run the restaurant. */
  /** Riders (their own assigned order, enforced in the service) and staff report location. */
  "tracking:write": { roles: [UserRole.RIDER, UserRole.OWNER, UserRole.ADMIN, UserRole.MANAGER, UserRole.SUPPORT] },
  "ops:read": { roles: [UserRole.OWNER, UserRole.ADMIN, UserRole.MANAGER] },
  /** Re-queue dead jobs. */
  "ops:manage": { roles: [UserRole.OWNER, UserRole.ADMIN] },
  "order:read": {
    roles: STAFF,
    owner: (actor, resource) => resource?.customerId === actor.id
  }
} as const satisfies Record<string, PolicyRule>;

export type PolicyAction = keyof typeof POLICY;

export type Decision = "allow" | "deny" | "not_found";

export function evaluate(actor: Actor | undefined, action: PolicyAction, resource?: unknown): Decision {
  if (!actor) {
    return "deny";
  }
  const rule: PolicyRule = POLICY[action];
  if (rule.roles.includes(actor.role as UserRole)) {
    return "allow";
  }
  if (rule.owner) {
    return resource !== undefined && rule.owner(actor, resource) ? "allow" : "not_found";
  }
  return "deny";
}
