/**
 * Who decides the price of an order created through the legacy POST /orders:
 *  - legacy:  the client (original behaviour)
 *  - shadow:  the client still decides, but the server recomputes and logs every difference
 *  - enforce: the server decides; client prices are ignored and unknown item names are rejected
 */
export type PricingAuthority = "legacy" | "shadow" | "enforce";

export function parsePricingAuthority(raw: string | undefined): PricingAuthority {
  const value = (raw ?? "shadow").toLowerCase();
  if (value === "legacy" || value === "shadow" || value === "enforce") {
    return value;
  }
  throw new Error(`PRICING_AUTHORITY must be legacy, shadow or enforce (got "${raw}").`);
}
