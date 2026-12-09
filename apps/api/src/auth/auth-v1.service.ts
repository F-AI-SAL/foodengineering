import { Injectable, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { AuthService } from "./auth.service";
import { MfaService } from "./mfa/mfa.service";
import { MfaTokenService } from "./mfa/mfa-token.service";
import { ClientContext, IssuedSession, SessionService } from "./session/session.service";

export type LoginOutcome =
  | { status: "authenticated"; issued: IssuedSession; mfaEnrollmentRecommended: boolean }
  | { status: "mfa_required"; mfaToken: string }
  | { status: "mfa_enrollment_required"; mfaToken: string };

const publicUser = { id: true, email: true, role: true, name: true } as const;

@Injectable()
export class AuthV1Service {
  constructor(
    private readonly auth: AuthService,
    private readonly sessions: SessionService,
    private readonly mfa: MfaService,
    private readonly mfaTokens: MfaTokenService,
    private readonly prisma: PrismaService
  ) {}

  async login(email: string, password: string, context: ClientContext): Promise<LoginOutcome> {
    const safe = await this.auth.validateUser(email, password);
    const user = { id: safe.id, email: safe.email, role: safe.role, name: safe.name };

    if (await this.mfa.isEnrolled(user.id)) {
      return { status: "mfa_required", mfaToken: await this.mfaTokens.sign(user.id, "mfa") };
    }
    const staff = this.mfa.isStaff(user.role);
    if (staff && this.mfa.isEnforced()) {
      return { status: "mfa_enrollment_required", mfaToken: await this.mfaTokens.sign(user.id, "mfa-enroll") };
    }
    return {
      status: "authenticated",
      issued: await this.sessions.create(user, context, false),
      mfaEnrollmentRecommended: staff
    };
  }

  async verifyMfa(mfaToken: string, code: string, context: ClientContext): Promise<IssuedSession> {
    const userId = await this.mfaTokens.verify(mfaToken, "mfa");
    if (!(await this.mfa.verifyLogin(userId, code))) {
      throw new UnauthorizedException("Invalid authentication code.");
    }
    return this.sessions.create(await this.requireUser(userId), context, true);
  }

  async startEnrollmentWithToken(mfaToken: string) {
    const userId = await this.mfaTokens.verify(mfaToken, "mfa-enroll");
    return this.mfa.startEnrollment(await this.requireUser(userId));
  }

  async confirmEnrollmentWithToken(mfaToken: string, code: string, context: ClientContext) {
    const userId = await this.mfaTokens.verify(mfaToken, "mfa-enroll");
    const { recoveryCodes } = await this.mfa.confirmEnrollment(userId, code);
    const issued = await this.sessions.create(await this.requireUser(userId), context, true);
    return { issued, recoveryCodes };
  }

  async startEnrollment(userId: string) {
    return this.mfa.startEnrollment(await this.requireUser(userId));
  }

  confirmEnrollment(userId: string, code: string) {
    return this.mfa.confirmEnrollment(userId, code);
  }

  async me(userId: string, sessionId?: string) {
    const [user, session, enrolled] = await Promise.all([
      this.requireUser(userId),
      sessionId ? this.prisma.session.findUnique({ where: { id: sessionId } }) : null,
      this.mfa.isEnrolled(userId)
    ]);
    return {
      user,
      session: session ? { id: session.id, mfaVerified: session.mfaVerified, expiresAt: session.expiresAt } : null,
      mfa: { enrolled, required: this.mfa.isStaff(user.role) && this.mfa.isEnforced() }
    };
  }

  private async requireUser(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: publicUser });
    if (!user) {
      throw new NotFoundException("User not found.");
    }
    return user;
  }
}
