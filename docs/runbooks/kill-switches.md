# Runbook: kill switches

Kill switches stop a risky capability immediately, without a deploy. A change reaches every API instance
within `FEATURE_FLAGS_TTL_MS` (default 15 s). Every change is written to `AuditLog`.

| Flag | Stops | Behaviour while off |
|---|---|---|
| `orders.public_enabled` | `POST /orders` (customer and staff) | `503` `{"code":"FEATURE_DISABLED"}` + `Retry-After: 60` |
| `reservations.public_enabled` | `POST /reservations` | same |
| `payments.checkout_enabled` | Starting new online payments | `503` `{"code":"FEATURE_DISABLED"}`; webhooks and refunds keep working |
| `comms.sending_enabled` | Sending email and WhatsApp (in-process comms) | Message jobs wait, nothing is lost; they send when it is turned back on |

## Turn a switch off / on (owner or admin token)
```bash
curl -X PUT "$API/feature-flags/orders.public_enabled" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"enabled": false, "reason": "payment incident, see #123"}'
```
Use `{"enabled": true}` to restore. `GET $API/feature-flags` lists every flag and whether the value comes from the database or the default.

## Failure behaviour
If the database is unreachable the API keeps serving the last known flag values (defaults if it never loaded any).
A flag-store outage therefore never blocks orders by itself, and a switch you set before the outage stays in force.

## Adding a flag
Add it to `FLAG_DEFINITIONS` in `apps/api/src/feature-flags/internal/flag-definitions.ts`, gate the route with
`@RequireFlag("<key>")`, and add an integration test. No migration is needed.
