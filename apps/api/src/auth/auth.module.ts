import { Module } from "@nestjs/common";
import { JwtModule, JwtService } from "@nestjs/jwt";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { createHmac } from "crypto";
import { AuthService } from "./auth.service";
import { AuthController } from "./auth.controller";
import { AuthV1Controller } from "./auth-v1.controller";
import { AuthV1Service } from "./auth-v1.service";
import { JwtStrategy } from "./jwt.strategy";
import { requireJwtSecret } from "./require-jwt-secret";
import { PrismaModule } from "../prisma/prisma.module";
import { NotificationsClient } from "../common/notifications.client";
import { AuthCookies } from "./session/auth-cookies";
import { SessionService } from "./session/session.service";
import { MfaService } from "./mfa/mfa.service";
import { MfaCrypto } from "./mfa/mfa-crypto";
import { MFA_JWT, MfaTokenService } from "./mfa/mfa-token.service";

@Module({
  imports: [
    PrismaModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: requireJwtSecret(config),
        signOptions: { expiresIn: config.get<string>("JWT_EXPIRES_IN") ?? "1d" }
      })
    })
  ],
  controllers: [AuthController, AuthV1Controller],
  providers: [
    AuthService,
    AuthV1Service,
    JwtStrategy,
    NotificationsClient,
    AuthCookies,
    SessionService,
    MfaService,
    MfaCrypto,
    MfaTokenService,
    {
      provide: MFA_JWT,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        new JwtService({ secret: createHmac("sha256", requireJwtSecret(config)).update("mfa-token").digest("hex") })
    }
  ],
  exports: [AuthService, JwtModule, SessionService]
})
export class AuthModule {}
