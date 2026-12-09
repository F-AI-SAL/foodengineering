# Runbook: outbox, job queue and in-process comms (P4)

## What exists
```
request ──tx──► order + OrderEvent + OutboxEvent      (one transaction: all or nothing)
                         │
              OutboxRelay (worker) ── subscribers ──► Job (dedupe key = outbox:<eventId>:<subscriber>:<channel>)
                                                          │
                                         JobWorker (FOR UPDATE SKIP LOCKED, lock expiry, retries, dead)
                                                          │
                                              comms.send ──► provider (SendGrid | SMTP | Twilio) ──► MessageLog
```
* `OutboxEvent`: domain events written in the same transaction as the change (`order.created`, `order.status_changed`).
* `Job`: Postgres queue. Claimed with `FOR UPDATE SKIP LOCKED`; a job whose worker died becomes claimable again when `lockedUntil` passes; retries use exponential backoff (30 s base, 1 h cap, ±20 % jitter); `maxAttempts` (default 8) then `dead`.
* `MessageLog`: one row per message (recipient, subject, provider, status, provider id). Never the body.
* Message payloads are replaced by `{}` after a successful send, because bodies can contain one-time links.

## Processes
One image, three roles, `PROCESS_ROLE`:

| Role | HTTP | Relay + job worker | Cron jobs |
|---|---|---|---|
| `all` (default) | yes | yes | yes — identical to today's single process |
| `web` | yes | no | no (stopped at boot) |
| `worker` | no | yes | yes |

Start a worker: `npm run start:worker` (needs `DATABASE_URL`, `JWT_SECRET`, `APP_URL`, provider env vars; same env as the API).
Run **either** `all` on one service, **or** `web` + `worker` as two services. Never `all` plus `worker` for the same database with
cron-sensitive jobs: the queue is safe to run on any number of processes, but crons (money backfill, automation scheduler, purges) would run twice.
`JOBS_ENABLED=false` turns the loops off in any role (tests use it).

Render example (not added to `render.yaml`, because it creates a billable service):
```yaml
  - type: worker
    name: food-engineering-worker
    runtime: node
    rootDir: apps/api
    buildCommand: npm ci && npm run build
    startCommand: npm run start:worker
```
and set `PROCESS_ROLE=web` on the API service.

## Turning it on (cutover from apps/notifications)
Default is `COMMS_MODE=remote`: the API still hands messages to `apps/notifications` over HTTP. Nothing changes until you switch.

1. Set the provider variables on the API (`EMAIL_PROVIDER`, `EMAIL_FROM`, `SENDGRID_API_KEY` or `SMTP_*`, `WHATSAPP_PROVIDER`, `WHATSAPP_FROM`, `TWILIO_*`). They are the same names the notifications service uses.
2. On **staging** set `COMMS_MODE=inprocess`, deploy, request a password reset, confirm the email arrives and `GET /v1/ops/queues` shows `dead: 0`.
3. Let the old service drain: `GET <notifications>/notifications/status` until `queued: 0`. Then production: set `COMMS_MODE=inprocess`.
4. Leave `apps/notifications` deployed but idle for a week, then retire it in P7. Rollback at any point: `COMMS_MODE=remote`.
5. Customer order messages are a separate switch: `COMMS_ORDER_NOTIFICATIONS=on` (needs `inprocess`). Off by default because it is new customer-facing behaviour. Statuses that notify: pending (received), confirmed, on_delivery, delivered, cancelled.

Because `inprocess` writes the message in the same transaction as the reset token, a reset link is never lost when the notifications service is down, which was the old failure mode.

## Operating it
| Need | How |
|---|---|
| Queue depth, oldest waiting job, dead jobs, outbox lag | `GET /v1/ops/queues` (owner/admin/manager) |
| Monitor / alert | Point an uptime monitor at `GET /health/queue`: 503 when the oldest due job or undispatched outbox event is older than `JOB_QUEUE_AGE_ALERT_SECONDS` (300), or any job/event is dead. The worker also logs `queue.alert …` at error level once a minute while breached (Sentry picks it up). **The alert is only "live" once you create that monitor.** |
| Stop all sending now | `PUT /feature-flags/comms.sending_enabled {"enabled":false}`. Messages wait (attempts not consumed) and go out when you turn it back on. |
| Dead jobs after fixing the cause | `POST /v1/ops/jobs/retry-dead {"type":"comms.send"}` (owner/admin) |
| What was sent to whom | `MessageLog` (90 days): `status` is `sent`, `failed`, `skipped` (no provider configured) or `sending` |

Tunables: `JOB_CONCURRENCY` 5, `JOB_POLL_MS` 1000, `JOB_VISIBILITY_MS` 120000 (must exceed the 20 s provider timeout), `OUTBOX_POLL_MS` 1000,
`JOB_RETENTION_DAYS` 14, `OUTBOX_RETENTION_DAYS` 14.

## Delivery guarantee, stated precisely
Sending to an email or WhatsApp provider cannot be made exactly-once from our side; this is **at-least-once with duplicate suppression**:
* A worker crash before or during the send: the lock expires, another worker sends. One message.
* A crash after the provider accepted the message but before we recorded it: the `MessageLog` row says `sending`, so the retry sends again. **This is the one residual duplicate window** (the gap between the provider's reply and one UPDATE). It is deliberate: for password resets and order updates a rare duplicate is better than a lost message.
* A crash after the send was recorded: the retry sees `sent` and does nothing.
* Two workers never hold the same job (`SKIP LOCKED`); a worker that lost its lock cannot overwrite the new owner's result (fenced completion).
These are covered by the "CRASH TEST" cases in `test/integration/outbox-jobs.int-spec.ts`.

## Known gaps
* Chat is not merged into comms here; it moves with the realtime work (P6).
* `apps/notifications` and its database stay in place (idle after cutover) until P7. The admin "notifications" page still reads that service's status endpoint.
* Outbox events are dispatched in id order per relay, but concurrent relays can finish out of order. Subscribers must not depend on order (customer messages do not).
* `GET /health/queue` is unauthenticated (counts only, no content) so a monitor can reach it; restrict it at the edge if you prefer.
* No per-recipient rate limit, quiet hours, templates table or unsubscribe handling yet.
* Provider webhooks (delivery receipts, bounces) are not consumed, so `sent` means "provider accepted".
* The automation module still has its own queue and is untouched.
