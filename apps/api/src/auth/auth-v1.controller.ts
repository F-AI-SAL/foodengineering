import { Body, Controller, Get, HttpCode, Post, Req, Res, UnauthorizedException } from "@nestjs/common";
import type { Request, Response } from "express";
import { Authorize } from "../policy";
import { AuthRateLimit } from "../security/rate-limit";
import { CsrfProtected } from "../security/csrf.guard";
import { AuthV1Service } from "./auth-v1.service";
import { LoginDto } from "./dto/login.dto";
import { MfaEnrollConfirmDto, MfaEnrollLoginConfirmDto, MfaTokenOnlyDto, MfaVerifyDto } from "./dto/mfa.dto";
import { Public } from "./public.decorator";
import { AuthCookies } from "./session/auth-cookies";
import { IssuedSession, SessionService } from "./session/session.service";
import type { JwtPayload } from "./jwt.strategy";

type AuthedRequest = Request & { user: JwtPayload };

@Controller({ path: "auth", version: "1" })
export class AuthV1Controller {
  constructor(
    private readonly authV1: AuthV1Service,
    private readonly sessions: SessionService,
    private readonly cookies: AuthCookies
  ) {}

  @Post("login")
  @Public()
  @AuthRateLimit()
  @HttpCode(200)
  async login(@Body() dto: LoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const outcome = await this.authV1.login(dto.email, dto.password, this.context(req));
    if (outcome.status !== "authenticated") {
      return outcome;
    }
    return {
      ...this.authenticated(res, outcome.issued),
      mfaEnrollmentRecommended: outcome.mfaEnrollmentRecommended
    };
  }

  @Post("mfa/verify")
  @Public()
  @AuthRateLimit()
  @HttpCode(200)
  async verifyMfa(@Body() dto: MfaVerifyDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.authenticated(res, await this.authV1.verifyMfa(dto.mfaToken, dto.code, this.context(req)));
  }

  /** Forced enrollment during sign-in (staff after MFA_ENFORCE_FROM): authenticated by the short-lived mfaToken. */
  @Post("mfa/enroll-login/start")
  @Public()
  @AuthRateLimit()
  @HttpCode(200)
  startEnrollmentWithToken(@Body() dto: MfaTokenOnlyDto) {
    return this.authV1.startEnrollmentWithToken(dto.mfaToken);
  }

  @Post("mfa/enroll-login/confirm")
  @Public()
  @AuthRateLimit()
  @HttpCode(200)
  async confirmEnrollmentWithToken(
    @Body() dto: MfaEnrollLoginConfirmDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response
  ) {
    const { issued, recoveryCodes } = await this.authV1.confirmEnrollmentWithToken(dto.mfaToken, dto.code, this.context(req));
    return { ...this.authenticated(res, issued), recoveryCodes };
  }

  @Post("mfa/enroll/start")
  @Authorize("auth:session")
  @HttpCode(200)
  startEnrollment(@Req() req: AuthedRequest) {
    return this.authV1.startEnrollment(req.user.sub);
  }

  @Post("mfa/enroll/confirm")
  @Authorize("auth:session")
  @AuthRateLimit()
  @HttpCode(200)
  confirmEnrollment(@Body() dto: MfaEnrollConfirmDto, @Req() req: AuthedRequest) {
    return this.authV1.confirmEnrollment(req.user.sub, dto.code);
  }

  @Post("refresh")
  @Public()
  @CsrfProtected()
  @AuthRateLimit()
  @HttpCode(200)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const token = this.cookies.readRefresh(req);
    if (!token) {
      throw new UnauthorizedException("No session.");
    }
    try {
      return this.authenticated(res, await this.sessions.rotate(token, this.context(req)));
    } catch (error) {
      this.cookies.clear(res);
      throw error;
    }
  }

  @Post("logout")
  @Public()
  @CsrfProtected()
  @HttpCode(200)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const token = this.cookies.readRefresh(req);
    if (token) {
      await this.sessions.revokeByRefreshToken(token);
    }
    this.cookies.clear(res);
    return { status: "ok" };
  }

  @Post("logout-all")
  @Authorize("auth:session")
  @HttpCode(200)
  async logoutAll(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    await this.sessions.revokeAllForUser(req.user.sub);
    this.cookies.clear(res);
    return { status: "ok" };
  }

  @Get("me")
  @Authorize("auth:session")
  me(@Req() req: AuthedRequest) {
    return this.authV1.me(req.user.sub, req.user.sid);
  }

  /** Short-lived token for the WebSocket handshake (cookies cannot be sent to the realtime host). */
  @Post("ws-token")
  @Authorize("auth:session")
  @HttpCode(200)
  wsToken(@Req() req: AuthedRequest) {
    const { sub, role, email, sid } = req.user;
    return this.sessions.issueWebSocketToken({ sub, role, email, sid });
  }

  private authenticated(res: Response, issued: IssuedSession) {
    const csrfToken = this.cookies.set(res, {
      access: issued.accessToken,
      refresh: issued.refreshToken,
      accessMaxAgeMs: issued.accessMaxAgeMs,
      refreshMaxAgeMs: issued.refreshMaxAgeMs
    });
    return { status: "authenticated" as const, user: issued.user, csrfToken };
  }

  private context(req: Request) {
    return { ip: req.ip, userAgent: req.headers["user-agent"] };
  }
}
