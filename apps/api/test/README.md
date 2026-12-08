# API tests

| Layer | Command | Needs | Files |
|---|---|---|---|
| Unit (+ coverage gates) | `npm run test:unit:cov` | nothing | `src/**/*.spec.ts` |
| Integration (real Postgres, real migrations) | `npm run test:integration` | `TEST_DATABASE_URL` | `test/integration/*.int-spec.ts` |
| E2E (boots AppModule over HTTP) | `npm run test:e2e` | migrated `DATABASE_URL` | `test/*.e2e-spec.ts` |

Local setup:
```bash
docker compose up -d                       # Postgres on :5432 (apps/api/docker-compose.yml)
export TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/aclass_bistro
npm run test:integration
```
Each integration run creates an isolated schema (`it_<random>`), applies every committed migration with
`prisma migrate deploy`, and drops the schema afterwards, so it is safe against a development database.
Coverage gates are per path in `jest.unit.config.ts`; raise them, never lower them.
