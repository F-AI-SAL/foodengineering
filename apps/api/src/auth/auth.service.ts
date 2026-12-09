import { ForbiddenException, Injectable, Logger, UnauthorizedException } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import * as bcrypt from "bcryptjs";
import { randomBytes, createHash } from "crypto";
import { ConfigService } from "@nestjs/config";
import { NotificationsClient } from "../common/notifications.client";
import { PrismaService } from "../prisma/prisma.service";
import { MfaService } from "./mfa/mfa.service";
import type { User } from "@prisma/client";

type SafeUser = Omit<User, "passwordHash">;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
    private readonly notificationsClient: NotificationsClient,
    private readonly mfa: MfaService
  ) {}

  async validateUser(email: string, password: string): Promise<SafeUser> {
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user || !user.passwordHash) {
      throw new UnauthorizedException("Invalid credentials.");
    }

    const isValid = await bcrypt.compare(password, user.passwordHash);
    if (!isValid) {
      throw new UnauthorizedException("Invalid credentials.");
    }

    const { passwordHash: _passwordHash, ...safe } = user;
    return safe;
  }

  async login(email: string, password: string) {
    const user = await this.validateUser(email, password);
    // The legacy endpoint has no second step, so it must not be a way around MFA.
    if ((await this.mfa.isEnrolled(user.id)) || (this.mfa.isStaff(user.role) && this.mfa.isEnforced())) {
      throw new ForbiddenException("This account requires the multi-factor sign-in flow.");
    }
    const payload = { sub: user.id, role: user.role, email: user.email };
    return {
      accessToken: await this.jwtService.signAsync(payload),
      user
    };
  }

  async requestPasswordReset(email: string) {
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) {
      return { message: "If the account exists, a reset link was sent." };
    }

    const rawToken = randomBytes(32).toString("hex");
    const tokenHash = createHash("sha256").update(rawToken).digest("hex");
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000);

    const appUrl = this.config.get<string>("APP_URL");
    if (!appUrl) {
      throw new UnauthorizedException("APP_URL is not configured.");
    }
    const resetUrl = `${appUrl}/admin/login?reset=${rawToken}`;
    const message = `Use this link to reset your password: ${resetUrl}`;
    const emailPayload = {
      to: user.email,
      subject: "Reset your Food Engineering password",
      html: `<p>${message}</p>`,
      text: message
    };

    // inprocess: the token and the messages commit together, so a reset link is never lost or sent for a token that
    // does not exist. remote (legacy): hand off after the commit, best effort, exactly as before.
    await this.prisma.$transaction(async (tx) => {
      await tx.passwordResetToken.create({ data: { userId: user.id, tokenHash, expiresAt } });
      if (this.notificationsClient.inProcess) {
        await this.notificationsClient.enqueue("email", emailPayload, { tx, dedupeKey: `password-reset:${tokenHash}:email` });
        if (user.phone) {
          await this.notificationsClient.enqueue("whatsapp", { to: user.phone, body: message }, { tx, dedupeKey: `password-reset:${tokenHash}:whatsapp` });
        }
      }
    });

    if (!this.notificationsClient.inProcess) {
      await this.notificationsClient.enqueue("email", emailPayload);
      if (user.phone) {
        await this.notificationsClient.enqueue("whatsapp", { to: user.phone, body: message });
      }
    }

    const response: { message: string; resetToken?: string } = {
      message: "If the account exists, a reset link was sent."
    };
    // Local development only, and only when explicitly enabled: never rely on NODE_ENV to keep tokens out of responses.
    if (process.env.NODE_ENV !== "production" && this.config.get<string>("EXPOSE_RESET_TOKEN") === "true") {
      response.resetToken = rawToken;
    }

    return response;
  }

  async resetPassword(token: string, password: string) {
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const record = await this.prisma.passwordResetToken.findUnique({
      where: { tokenHash },
      include: { user: true }
    });

    if (!record || record.usedAt || record.expiresAt < new Date()) {
      throw new UnauthorizedException("Reset token is invalid or expired.");
    }

    const passwordHash = await bcrypt.hash(password, 10);
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: record.userId },
        data: { passwordHash }
      }),
      this.prisma.passwordResetToken.update({
        where: { id: record.id },
        data: { usedAt: new Date() }
      }),
      // A password reset must end every existing session.
      this.prisma.session.updateMany({
        where: { userId: record.userId, revokedAt: null },
        data: { revokedAt: new Date() }
      })
    ]);

    return { message: "Password reset successful." };
  }
}
