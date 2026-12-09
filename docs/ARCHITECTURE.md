# Architecture

One deployable backend (the API) plus the web app. Everything else is legacy that is being retired.

```
Browser ── HTTPS ──► Web (Next.js, Vercel)  ── same-origin /api/* rewrite ──► API
Browser ── WSS ────────────────────────────────────────────────────────────► API  (/ws)
                                                   API ──► PostgreSQL (one database)
```

`PROCESS_ROLE=all|web|worker` lets the same image run as HTTP replicas and/or a background worker.

## What lives in the API (`apps/api`)

| Concern | Where | Notes |
|---|---|---|
| Auth, sessions, MFA, CSRF | `auth`, `security`, `policy` | cookie sessions; `@Authorize(action)` policy matrix |
| Orders, pricing, money | `orders`, `checkout`, `pricing`, `money` | integer minor units, state machine, idempotency |
| Payments | `payments` | hosted checkout, webhook inbox, append-only ledger, reconciliation |
| Async work | `outbox`, `jobs`, `comms` | transactional outbox, Postgres job queue, email/WhatsApp, `MessageLog` |
| Realtime | `realtime` | push-only WebSocket, single-use tickets, per-channel authorization, LISTEN/NOTIFY fan-out |
| Feature flags / kill switches | `feature-flags` | |

Runbooks: `docs/runbooks/` (checkout-pricing, money-and-orders, outbox-jobs-comms, payments, realtime, edge-and-sessions, kill-switches, retire-legacy-services).

## Data

A single PostgreSQL database owned by the API (Prisma is the schema source of truth; migrations are linted by squawk and
checked for drift in CI). Chat and tracking now live in the API database only. There are no cross-service transactions
left to reason about: state change + event + realtime push commit together or not at all.

## Legacy, being retired (see `docs/runbooks/retire-legacy-services.md`)

- `apps/gateway`: reverse proxy, deprecated in P6, counts its own traffic.
- `apps/realtime`: superseded by `apps/api/src/realtime`.
- `apps/notifications`: still used only while `COMMS_MODE=remote`; superseded by the outbox + job queue.

## Known gaps

1. Observability is uneven: Sentry in the API only, no cross-service correlation ids.
2. No root workspace: each app installs and builds independently.
3. The web app has no unit-test runner, and no browser test covers the WebSocket flow.
4. Deploys are gated by `DEPLOY_ENABLED`; only the API (Render/Railway) and web (Vercel) have deploy configs.
