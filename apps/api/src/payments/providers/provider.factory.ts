import { Logger } from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import { PaymentProvider } from "../payment-provider";
import { FakeProvider } from "./fake.provider";
import { StripeProvider } from "./stripe.provider";

const setting = (config: ConfigService, key: string) => {
  const v = config.get<string>(key) ?? process.env[key];
  return v && v.trim() ? v.trim() : undefined;
};

/** PAYMENT_PROVIDER=none (default) | stripe | fake (tests/local only; refused in production). */
export function buildProvider(config: ConfigService, logger: Logger): PaymentProvider | null {
  const kind = (setting(config, "PAYMENT_PROVIDER") ?? "none").toLowerCase();
  if (kind === "fake") {
    if ((setting(config, "NODE_ENV") ?? process.env.NODE_ENV) === "production") {
      throw new Error("PAYMENT_PROVIDER=fake is a test provider and must not be used in production.");
    }
    return new FakeProvider();
  }
  if (kind === "stripe") {
    const secretKey = setting(config, "STRIPE_SECRET_KEY");
    const webhookSecret = setting(config, "STRIPE_WEBHOOK_SECRET");
    if (!secretKey || !webhookSecret) {
      logger.error("PAYMENT_PROVIDER=stripe but STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET is missing: payments are disabled.");
      return null;
    }
    const tolerance = Number(setting(config, "PAYMENT_WEBHOOK_TOLERANCE_SECONDS"));
    return new StripeProvider({ secretKey, webhookSecret, toleranceSeconds: tolerance > 0 ? tolerance : undefined });
  }
  return null;
}
