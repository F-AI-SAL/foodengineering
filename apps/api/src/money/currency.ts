import { ConfigService } from "@nestjs/config";
import { exponentOf } from "./money";

/** The shop's single trading currency (ISO 4217). Set MONEY_CURRENCY; validated at startup. */
export function shopCurrency(config: Pick<ConfigService, "get">): string {
  const value = (config.get<string>("MONEY_CURRENCY") ?? "USD").trim().toUpperCase();
  exponentOf(value);
  return value;
}
