export interface FlagDefinition {
  /** Effective value when no database row exists. Kill switches default to ON (capability enabled). */
  readonly defaultEnabled: boolean;
  readonly description: string;
}

/**
 * The registry is the source of truth for which flags exist. Rows in the FeatureFlag table
 * only override these defaults. Flags not listed here cannot be created through the API.
 */
export const FLAG_DEFINITIONS = {
  "orders.public_enabled": {
    defaultEnabled: true,
    description: "Kill switch: allow order creation via POST /orders. Disable to stop new orders immediately."
  },
  "reservations.public_enabled": {
    defaultEnabled: true,
    description: "Kill switch: allow reservation creation via POST /reservations."
  }
} as const satisfies Record<string, FlagDefinition>;

export type FlagKey = keyof typeof FLAG_DEFINITIONS;

export const FLAG_KEYS = Object.keys(FLAG_DEFINITIONS) as FlagKey[];

export function isFlagKey(value: string): value is FlagKey {
  return Object.prototype.hasOwnProperty.call(FLAG_DEFINITIONS, value);
}
