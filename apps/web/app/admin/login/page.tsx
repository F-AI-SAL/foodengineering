"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ADMIN_API_BASE } from "@/lib/auth";
import { Button } from "@/components/design-system/Button";
import { Card } from "@/components/design-system/Card";
import { FieldWrapper, Input } from "@/components/design-system/Form";

type LoginResponse =
  | { status: "authenticated"; mfaEnrollmentRecommended?: boolean; recoveryCodes?: string[] }
  | { status: "mfa_required"; mfaToken: string }
  | { status: "mfa_enrollment_required"; mfaToken: string };

type Mode = "login" | "mfa" | "enroll" | "recovery" | "forgot" | "reset";

const postJson = (path: string, body: unknown) =>
  fetch(`${ADMIN_API_BASE}${path}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });

export default function AdminLoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [resetToken, setResetToken] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [mfaToken, setMfaToken] = useState("");
  const [code, setCode] = useState("");
  const [enrollment, setEnrollment] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [mode, setMode] = useState<Mode>("login");
  const [status, setStatus] = useState("");

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const token = params.get("reset");
    if (token) {
      setResetToken(token);
      setMode("reset");
    }
  }, []);

  const finish = () => {
    setStatus("Success. Redirecting...");
    router.replace("/admin");
  };

  const handleLogin = async () => {
    setStatus("Signing in...");
    try {
      const response = await postJson("/v1/auth/login", { email, password });
      if (!response.ok) {
        throw new Error("Login failed");
      }
      const data = (await response.json()) as LoginResponse;
      setPassword("");
      if (data.status === "authenticated") {
        finish();
      } else if (data.status === "mfa_required") {
        setMfaToken(data.mfaToken);
        setCode("");
        setMode("mfa");
        setStatus("Enter the code from your authenticator app.");
      } else {
        setMfaToken(data.mfaToken);
        const start = await postJson("/v1/auth/mfa/enroll-login/start", { mfaToken: data.mfaToken });
        if (!start.ok) {
          throw new Error("Enrollment failed");
        }
        setEnrollment((await start.json()) as { secret: string; otpauthUrl: string });
        setCode("");
        setMode("enroll");
        setStatus("Two-step verification is required for staff accounts.");
      }
    } catch {
      setStatus("Invalid credentials.");
    }
  };

  const handleMfa = async () => {
    setStatus("Verifying...");
    try {
      const response = await postJson("/v1/auth/mfa/verify", { mfaToken, code: code.trim() });
      if (!response.ok) {
        throw new Error("Invalid code");
      }
      finish();
    } catch {
      setStatus("Invalid or expired code. Sign in again if the problem persists.");
    }
  };

  const handleEnrollConfirm = async () => {
    setStatus("Verifying...");
    try {
      const response = await postJson("/v1/auth/mfa/enroll-login/confirm", { mfaToken, code: code.trim() });
      if (!response.ok) {
        throw new Error("Invalid code");
      }
      const data = (await response.json()) as { recoveryCodes?: string[] };
      setRecoveryCodes(data.recoveryCodes ?? []);
      setMode("recovery");
      setStatus("Two-step verification is on. Save your recovery codes now: they are shown only once.");
    } catch {
      setStatus("That code did not match. Check the app and try again.");
    }
  };

  const handleForgot = async () => {
    setStatus("Sending reset link...");
    try {
      const response = await postJson("/auth/forgot-password", { email });
      if (!response.ok) {
        throw new Error("Request failed");
      }
      setStatus("If that account exists, a reset link is on its way.");
    } catch {
      setStatus("Unable to start reset flow.");
    }
  };

  const handleReset = async () => {
    setStatus("Updating password...");
    try {
      const response = await postJson("/auth/reset-password", { token: resetToken, password: newPassword });
      if (!response.ok) {
        throw new Error("Reset failed");
      }
      setStatus("Password updated. Sign in now.");
      setMode("login");
    } catch {
      setStatus("Reset token invalid or expired.");
    }
  };

  return (
    <div className="mx-auto flex min-h-[70vh] w-full max-w-xl items-center">
      <Card title="Admin Login" subtitle="Sign in to manage Food Engineering.">
        <div className="space-y-md">
          {mode === "login" || mode === "forgot" ? (
            <FieldWrapper label="Email">
              <Input type="email" autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} />
            </FieldWrapper>
          ) : null}

          {mode === "login" ? (
            <>
              <FieldWrapper label="Password">
                <Input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} />
              </FieldWrapper>
              <div className="flex flex-wrap items-center gap-sm">
                <Button variant="primary" onClick={handleLogin}>
                  Sign in
                </Button>
                <Button variant="ghost" onClick={() => setMode("forgot")}>
                  Forgot password
                </Button>
              </div>
            </>
          ) : null}

          {mode === "mfa" ? (
            <>
              <FieldWrapper label="Authentication code or recovery code">
                <Input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(event) => setCode(event.target.value)} />
              </FieldWrapper>
              <div className="flex flex-wrap items-center gap-sm">
                <Button variant="primary" onClick={handleMfa}>
                  Verify
                </Button>
                <Button variant="ghost" onClick={() => setMode("login")}>
                  Back to login
                </Button>
              </div>
            </>
          ) : null}

          {mode === "enroll" && enrollment ? (
            <>
              <p className="text-sm">
                Add this account to an authenticator app (scan the link as a QR code or enter the key manually), then enter the 6-digit code.
              </p>
              <FieldWrapper label="Setup key">
                <Input readOnly value={enrollment.secret} />
              </FieldWrapper>
              <FieldWrapper label="otpauth link">
                <Input readOnly value={enrollment.otpauthUrl} />
              </FieldWrapper>
              <FieldWrapper label="6-digit code">
                <Input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(event) => setCode(event.target.value)} />
              </FieldWrapper>
              <Button variant="primary" onClick={handleEnrollConfirm}>
                Turn on and continue
              </Button>
            </>
          ) : null}

          {mode === "recovery" ? (
            <>
              <ul className="grid grid-cols-2 gap-xs font-mono text-sm">
                {recoveryCodes.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
              <Button variant="primary" onClick={finish}>
                I have saved these codes
              </Button>
            </>
          ) : null}

          {mode === "forgot" ? (
            <>
              <Button variant="primary" onClick={handleForgot}>
                Send reset link
              </Button>
              <Button variant="ghost" onClick={() => setMode("login")}>
                Back to login
              </Button>
            </>
          ) : null}

          {mode === "reset" ? (
            <>
              <FieldWrapper label="Reset token">
                <Input value={resetToken} onChange={(event) => setResetToken(event.target.value)} />
              </FieldWrapper>
              <FieldWrapper label="New password">
                <Input type="password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} />
              </FieldWrapper>
              <div className="flex flex-wrap items-center gap-sm">
                <Button variant="primary" onClick={handleReset}>
                  Update password
                </Button>
                <Button variant="ghost" onClick={() => setMode("login")}>
                  Back to login
                </Button>
              </div>
            </>
          ) : null}

          <p className="text-xs text-muted">{status}</p>
        </div>
      </Card>
    </div>
  );
}
