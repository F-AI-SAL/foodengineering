import type { Config } from "jest";

const config: Config = {
  moduleFileExtensions: ["js", "json", "ts"],
  rootDir: ".",
  testRegex: "\\.spec\\.ts$",
  testPathIgnorePatterns: ["\\.e2e-spec\\.ts$", "\\.int-spec\\.ts$"],
  transform: {
    "^.+\\.(t|j)s$": ["ts-jest", { tsconfig: "tsconfig.json" }]
  },
  collectCoverageFrom: ["src/**/*.ts", "!src/**/*.spec.ts", "!src/main.ts", "!src/**/*.module.ts", "!src/**/index.ts"],
  coverageDirectory: "./coverage",
  coverageReporters: ["text-summary", "lcov"],
  // Per-path gates for critical modules. Ratchet upward; never lower. Global coverage is reported, not gated.
  coverageThreshold: {
    global: {},
    "./src/feature-flags/": { statements: 95, branches: 90, functions: 95, lines: 95 },
    // Pure decision logic (no I/O) must stay fully unit-tested; DB-backed services are covered by integration tests.
    "./src/policy/internal/policy.engine.ts": { statements: 95, branches: 90, functions: 95, lines: 95 },
    "./src/policy/internal/policy.guard.ts": { statements: 90, branches: 85, functions: 90, lines: 90 },
    "./src/security/origin-lock.ts": { statements: 95, branches: 90, functions: 95, lines: 95 },
    "./src/security/csrf.guard.ts": { statements: 90, branches: 80, functions: 70, lines: 90 },
    "./src/auth/mfa/totp.ts": { statements: 90, branches: 80, functions: 90, lines: 90 },
    "./src/pricing/pricing.core.ts": { statements: 95, branches: 85, functions: 95, lines: 95 },
    "./src/pricing/pricing-authority.ts": { statements: 95, branches: 90, functions: 95, lines: 95 },
    "./src/money/money.ts": { statements: 95, branches: 90, functions: 95, lines: 95 },
    "./src/orders/state/order-state.ts": { statements: 95, branches: 90, functions: 95, lines: 95 },
    "./src/jobs/backoff.ts": { statements: 95, branches: 90, functions: 95, lines: 95 },
    "./src/jobs/process-role.ts": { statements: 95, branches: 90, functions: 95, lines: 95 },
    "./src/comms/templates.ts": { statements: 90, branches: 85, functions: 95, lines: 90 },
    "./src/payments/ledger.ts": { statements: 95, branches: 90, functions: 95, lines: 95 },
    "./src/payments/providers/stripe-signature.ts": { statements: 95, branches: 90, functions: 95, lines: 95 },
    "./src/payments/providers/stripe.provider.ts": { statements: 90, branches: 75, functions: 90, lines: 90 },
    "./src/realtime/channels.ts": { statements: 95, branches: 90, functions: 95, lines: 95 },
    "./src/realtime/protocol.ts": { statements: 95, branches: 90, functions: 95, lines: 95 },
    "./src/auth/mfa/mfa-crypto.ts": { statements: 90, branches: 80, functions: 90, lines: 90 }
  },
  testEnvironment: "node"
};

export default config;
