import { Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { APP_GUARD } from "@nestjs/core";
import { ThrottlerModule } from "@nestjs/throttler";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { PolicyGuard, PolicyModule } from "../policy";
import { CsrfGuard } from "./csrf.guard";
import { AppThrottlerGuard, rateLimitOptions } from "./rate-limit";

/**
 * Registers the global guards in a single, explicit order (APP_GUARD order follows provider order):
 * rate limit -> authenticate -> CSRF -> authorize.
 */
@Module({
  imports: [
    PolicyModule,
    ThrottlerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => rateLimitOptions(config)
    })
  ],
  providers: [
    { provide: APP_GUARD, useClass: AppThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: CsrfGuard },
    { provide: APP_GUARD, useClass: PolicyGuard }
  ]
})
export class SecurityModule {}
