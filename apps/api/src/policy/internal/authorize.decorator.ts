import { SetMetadata } from "@nestjs/common";
import type { PolicyAction } from "./policy.engine";

export const AUTHORIZE_KEY = "policyAction";

/** Declare which policy action a route performs. Evaluated by the global PolicyGuard. */
export const Authorize = (action: PolicyAction) => SetMetadata(AUTHORIZE_KEY, action);
