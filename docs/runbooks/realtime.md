# Realtime (P6)

Push-only WebSocket served by the API process at `WS_PATH` (default `/ws`). The standalone `apps/gateway` and
`apps/realtime` services are **deprecated**: nothing in the web app uses them any more. They are removed in P7 after
**7 consecutive days of zero gateway traffic** (see "Retiring the gateway").

## How it works

1. Browser `POST /v1/realtime/tickets` (cookies + CSRF; anonymous visitors get an anonymous ticket).
   Response: `{ ticket, expiresInSeconds }`. Only a SHA-256 hash is stored.
2. Browser opens `wss://<api>/ws?ticket=<ticket>`. The ticket is redeemed once by a conditional `UPDATE ... RETURNING`
   (a second socket with the same ticket gets 401), checked for expiry, and the `Origin` header must be in `CORS_ORIGIN`
   (otherwise 403; this blocks cross-site WebSocket hijacking).
3. The client sends only `{"type":"subscribe"|"unsubscribe","channel":...}` or `{"type":"pong"}`. Anything else is
   rejected; 5 bad frames close the socket (1008). Frames over 1 KiB are rejected. Writes (chat, rider location) go
   through the HTTP API.
4. Each subscribe is authorized against the database (`channel.service.ts` + pure `decideSubscribe`):

   | Channel | Who |
   |---|---|
   | `menu` | anyone |
   | `staff:orders` | owner/admin/manager/support |
   | `order:<id>` | staff, the order's customer, the assigned rider; anonymous only if `REALTIME_PUBLIC_ORDER_TRACKING=on` |
   | `chat:<threadId>` | staff, the order's customer |

   Other people's orders/threads answer `not_found`, never `forbidden`, so ids cannot be probed.
5. On subscribe to `order:<id>` the server sends the current status and last known location (snapshot), so a late joiner
   is not blank.
6. Publishing uses `RealtimePublisher.publish(tx, channel, event, data)` **with the transaction client**, which issues
   `pg_notify`. Postgres delivers a NOTIFY only if the transaction commits, so a rolled-back status change is never
   announced. Every API instance LISTENs on `realtime_<schema>` and fans out to its own sockets, so multiple instances
   work without Redis. Payloads carry ids and the new state only; payloads over ~7 KB are sent with `truncated: true`.
7. If the LISTEN connection drops, the bus reconnects with backoff and tells clients `{"type":"resync"}`; the web hook
   re-fetches what it displays. Clients also resync after every reconnect.

## Operating limits (env)

`REALTIME_MAX_CONNECTIONS` (2000), `REALTIME_MAX_CONNECTIONS_PER_USER` (5), `REALTIME_MAX_CONNECTION_SECONDS` (3600,
then close code 4001 and the client reconnects with a fresh ticket), `REALTIME_TICKET_TTL_SECONDS` (30).
Heartbeat: ping every 25 s; dead sockets are terminated. Slow consumers (>1 MB buffered) are dropped.

`GET /v1/ops/realtime` (owner/admin/manager): connections, authenticated count, subscriptions by kind, delivered,
rejected upgrades, slow consumers dropped, bus state (`listening`, `reconnects`).

## Deploy notes

- The reverse proxy / platform in front of the API must allow WebSocket upgrades on `/ws` and keep idle connections
  for at least 60 s. A same-origin `/api/*` rewrite does **not** carry WebSockets: point `NEXT_PUBLIC_WS_URL` at the API
  host directly (e.g. `wss://api.example.com/ws`) and make sure that origin is allowed by `CORS_ORIGIN`.
- Postgres LISTEN needs a **direct** (session) connection. Behind PgBouncer in transaction mode, `DATABASE_URL` is fine
  for publishing but LISTEN will not work: set the API to a direct connection string (the bus uses `DATABASE_URL`).
- Worker processes (`PROCESS_ROLE=worker`) have no HTTP server and open no sockets; they can still publish.

## Tracking and chat writes

- `POST /v1/tracking/updates {orderId, lat, lng}`: action `tracking:write`. A rider may only report for the order
  assigned to them (others get 404); staff may correct. Finished orders (`delivered`, `cancelled`) answer 409.
  The stored row is what gets pushed.
- `POST /chat/messages {threadId, message}`: sender role/name come from the session; body-supplied sender fields are
  rejected by validation. Access is limited to staff and the order's customer (404 otherwise).
- `/v1/auth/ws-token` no longer exists.

## Retiring the gateway

The gateway counts every proxied request, adds `Deprecation: true`, logs `gateway.deprecated_traffic`, and exposes
`GET /deprecation-stats` (`requestsSinceStart`, `startedAt`). Retire it when:
- `requestsSinceStart` has not moved (other than your own checks) for 7 days, **and**
- `NEXT_PUBLIC_API_URL` / `NEXT_PUBLIC_WS_URL` in production point at the API.

Rollback of P6 itself: redeploy the previous web build (it uses the gateway); the API changes are additive except the
removed `ws-token` endpoint and the API-side WebSocket gateways, which never worked with browsers.

## Not verified

No browser end-to-end test exists (the web app has no E2E runner for sockets); the protocol is covered by integration
tests with a real `ws` client and a real-process smoke test (valid ticket, reused ticket, forged ticket, bad origin).
Behaviour behind your actual proxy/CDN (idle timeouts, upgrade support) must be checked in staging.
