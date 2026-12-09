export const IDEMPOTENT_OPTIONS = "idempotentOptions";

export interface IdempotentOptions {
  /** Reject requests without an Idempotency-Key (v2 routes). Legacy routes leave it optional. */
  required?: boolean;
}
