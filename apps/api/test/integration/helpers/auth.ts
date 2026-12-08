import { JwtService } from "@nestjs/jwt";

export type TestRole = "owner" | "admin" | "manager" | "support" | "rider" | "customer";

/** Signs a JWT the API accepts (the JWT strategy trusts the payload; no user row is required). */
export function bearer(role: TestRole, sub = `test-${role}`): string {
  const jwt = new JwtService({ secret: process.env.JWT_SECRET, signOptions: { expiresIn: "5m" } });
  return `Bearer ${jwt.sign({ sub, role, email: `${sub}@example.test` })}`;
}
