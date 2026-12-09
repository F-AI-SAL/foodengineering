# Retiring the gateway, realtime and notifications services (P7)

Nothing here is automatic. Each retirement has a precondition that only production can confirm; delete the code only
after it holds. Deleting is a plain `git rm` plus the CI/compose edits listed below, and is reversible from git history.

## 1. Notifications service (`apps/notifications`)

Precondition: `COMMS_MODE=inprocess` has been live and healthy (`GET /health/queue` stable, `/notifications/status`
showing sends) for as long as you consider safe.

Cutover (in this order):
1. Set `COMMS_MODE=inprocess` on the API (and the worker, if separate). New messages are now jobs in the API database.
2. Stop the old notifications service so it stops sending.
3. Carry over what it still had queued:
   ```bash
   cd apps/api
   LEGACY_DATABASE_URL=postgresql://.../notifications_db npm run comms:import-legacy            # dry run
   LEGACY_DATABASE_URL=postgresql://.../notifications_db npm run comms:import-legacy -- --apply
   ```
   It copies only `queued`/`processing` rows, skips malformed ones (it reports why), and is idempotent (dedupe by legacy
   id), so re-running is safe. Messages already `sent` or `failed` stay in the old database as history.
4. Retire: remove `apps/notifications`, the `notifications` entry in the `.github/workflows/ci.yml` service matrix,
   the `postgres_notifications` service and volume in `docker-compose.db.yml`, `NOTIFICATIONS_URL` /
   `NOTIFICATIONS_SHARED_SECRET` and the `remote` branch of `NotificationsClient`. Keep a `pg_dump` of
   `notifications_db` for as long as you need the send history.

## 2. Realtime service (`apps/realtime`) and gateway (`apps/gateway`)

Precondition: the gateway's `GET /deprecation-stats` `requestsSinceStart` has not moved for 7 consecutive days
(ignore your own checks) and production web uses `NEXT_PUBLIC_API_URL` / `NEXT_PUBLIC_WS_URL` pointing at the API.
P6 shipped on 2026-12-09, so the earliest date is 2026-12-16 and only if the counter stayed flat.

Retire: remove `apps/gateway` and `apps/realtime`, their CI matrix entries, `postgres_realtime` in
`docker-compose.db.yml`, and the gateway/realtime sections of the README. Old chat/tracking rows in `realtime_db`
are not migrated (the web app never read them from the API); dump the database if you want to keep them.

## 3. After both

The `ci.yml` `services` job has an empty matrix and can be deleted. The README topology and `CLAUDE.md` structure
sections should drop the legacy apps.
