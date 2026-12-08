// Runs in every test file before modules load. DATABASE_URL is set by global-setup.
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "integration-test-secret-0123456789abcdef";
process.env.APP_URL = "http://localhost:3000";
process.env.CORS_ORIGIN = "http://localhost:3000";
process.env.STORAGE_PROVIDER = "disabled";
// Always read flags from the database so tests are deterministic.
process.env.FEATURE_FLAGS_TTL_MS = "0";
