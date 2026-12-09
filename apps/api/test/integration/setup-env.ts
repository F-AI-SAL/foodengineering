// Runs in every test file before modules load. DATABASE_URL is set by global-setup.
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "integration-test-secret-0123456789abcdef";
process.env.APP_URL = "http://localhost:3000";
process.env.CORS_ORIGIN = "http://localhost:3000";
process.env.STORAGE_PROVIDER = "disabled";
// Always read flags from the database so tests are deterministic.
process.env.FEATURE_FLAGS_TTL_MS = "0";

// Security layer: mirror the target (enforcing) configuration; individual tests override as needed.
process.env.POLICY_MODE = "enforce";
process.env.POLICY_FAIL_ON_UNDECLARED = "true";
process.env.COOKIE_SECURE = "false";
process.env.MFA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.RATE_LIMIT_DEFAULT_PER_MIN = "100000";
process.env.RATE_LIMIT_AUTH_PER_MIN = "100000";
process.env.RATE_LIMIT_PUBLIC_WRITE_PER_MIN = "100000";
process.env.RATE_LIMIT_LOGIN_PER_ACCOUNT = "100000";
process.env.REFRESH_REUSE_GRACE_MS = "0";
delete process.env.ORIGIN_SHARED_SECRET;
delete process.env.MFA_ENFORCE_FROM;

// Background loops are off in tests: they drive the relay and the worker explicitly (runOnce) for determinism.
process.env.JOBS_ENABLED = "false";
process.env.EMAIL_PROVIDER = "memory";
process.env.WHATSAPP_PROVIDER = "memory";
process.env.COMMS_MODE = "inprocess";

// Payments: the in-memory provider, with the same signature scheme as the real adapter.
process.env.PAYMENT_PROVIDER = "fake";
process.env.PAYMENTS_MODE = "optional";
