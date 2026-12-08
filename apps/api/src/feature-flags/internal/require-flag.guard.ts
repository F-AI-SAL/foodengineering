import {
  applyDecorators,
  CanActivate,
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  SetMetadata,
  UseGuards
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Request, Response } from "express";
import { FlagKey } from "./flag-definitions";
import { FeatureFlagsService } from "./feature-flags.service";

export const REQUIRED_FLAG_KEY = "requiredFeatureFlag";
export const RETRY_AFTER_SECONDS = "60";

@Injectable()
export class RequireFlagGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly flags: FeatureFlagsService
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const flag = this.reflector.getAllAndOverride<FlagKey | undefined>(REQUIRED_FLAG_KEY, [
      context.getHandler(),
      context.getClass()
    ]);
    if (!flag) {
      return true;
    }

    const http = context.switchToHttp();
    const request = http.getRequest<Request & { user?: { sub?: string } }>();
    const subjectId = request.user?.sub ?? request.ip;

    if (await this.flags.isEnabled(flag, subjectId)) {
      return true;
    }

    http.getResponse<Response>().setHeader("Retry-After", RETRY_AFTER_SECONDS);
    throw new ServiceUnavailableException({
      statusCode: 503,
      error: "Service Unavailable",
      message: "This feature is temporarily unavailable.",
      code: "FEATURE_DISABLED"
    });
  }
}

/** Gate a route behind a kill switch. Evaluated after class-level guards (auth/roles). */
export const RequireFlag = (flag: FlagKey) =>
  applyDecorators(SetMetadata(REQUIRED_FLAG_KEY, flag), UseGuards(RequireFlagGuard));
