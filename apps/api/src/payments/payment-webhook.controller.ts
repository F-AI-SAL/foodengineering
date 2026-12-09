import { BadRequestException, Controller, Headers, HttpCode, Inject, NotFoundException, Param, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { Public } from "../auth/public.decorator";
import { NoRateLimit } from "../security/rate-limit";
import { InvalidWebhookError, PaymentProvider } from "./payment-provider";
import { PaymentEventsService } from "./payment-events.service";
import { PAYMENT_PROVIDER } from "./payments.tokens";

/**
 * Provider -> us. Public by necessity, so the signature over the raw body is the only authentication: anything that does
 * not verify is rejected before it touches the database. Not rate limited (the provider retries), not CSRF-relevant.
 */
@Controller({ path: "payments/webhooks", version: "1" })
@Public()
@NoRateLimit()
export class PaymentWebhookController {
  constructor(
    private readonly events: PaymentEventsService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider | null
  ) {}

  @Post(":provider")
  @HttpCode(200)
  async receive(@Param("provider") name: string, @Req() req: Request & { rawBody?: Buffer }, @Headers() headers: Record<string, string | string[] | undefined>) {
    if (!this.provider || this.provider.name !== name) {
      throw new NotFoundException();
    }
    if (!req.rawBody) {
      throw new BadRequestException("Raw body unavailable.");
    }
    try {
      const out = await this.events.ingestWebhook(req.rawBody, headers);
      return { received: true, duplicate: out.duplicate };
    } catch (error) {
      if (error instanceof InvalidWebhookError) {
        // No detail on purpose: do not help someone probing the signature scheme.
        throw new BadRequestException("Invalid webhook.");
      }
      throw error;
    }
  }
}
