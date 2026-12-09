# Runbook: payments, ledger and reconciliation (P5)

## What exists
```
customer ──POST /v1/orders/:id/payments──► Payment(created) ──► provider.createCheckout ──► requires_action + checkoutUrl
                                                                    │ customer pays on the provider's hosted page
provider ──POST /v1/payments/webhooks/<provider>──► verify signature over the raw body ──► PaymentEvent inbox (unique per event id)
                                                                    │ job payments.process_event (P4 queue)
                                       conditional state change + LedgerEntry + Order.paymentStatus + outbox event, one transaction
nightly / on demand: Reconciliation compares our rows with the provider's listing, heals lost webhooks, opens issues for the rest
```
* **The server owns the amount.** A payment's amount and currency are copied from the order's `totalMinor`/`currency`. The request body carries no money.
* **Webhooks are the source of truth**, not the browser redirect. The success URL only shows a "thanks" page.
* **Ledger** (`LedgerEntry`): append-only (a database trigger rejects UPDATE/DELETE). Charges are positive, refunds negative; `entryKey` makes writing idempotent. `Σ ledger per payment = amount − refunded` is checked by reconciliation.
* **Idempotency everywhere:** `Idempotency-Key` on create and refund; the provider call carries our payment/refund id as its own idempotency key; webhook events are deduplicated by `(provider, eventId)`; state changes are conditional `UPDATE … WHERE status …`.
* **Refunds** reserve the amount with a conditional UPDATE before calling the provider, so concurrent requests cannot refund more than was collected. The final state arrives by webhook.

## Configuration
| Variable | Meaning |
|---|---|
| `PAYMENTS_MODE` | `off` (default: endpoints answer 503 `payments_disabled`), `optional`, `required` (an order cannot be moved to `confirmed` until `paymentStatus = paid`) |
| `PAYMENT_PROVIDER` | `none` (default), `stripe`, `fake` (tests/local, refused in production) |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Stripe adapter. Without both, payments stay disabled and an error is logged |
| `PAYMENTS_SUCCESS_URL`, `PAYMENTS_CANCEL_URL` | Where the hosted page sends the customer (defaults under `APP_URL/account`) |
| `PAYMENTS_AUTO_CONFIRM` | `on`: when payment succeeds and the order is still `pending`, confirm it (actor `system`) |
| `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` | Replay window, default 300 |

Kill switch: `payments.checkout_enabled` stops **new** checkouts; webhooks and refunds keep working. `PUT /feature-flags/payments.checkout_enabled {"enabled": false, "reason": "…"}`.

Webhook URL to register at the provider: `https://<api-host>/v1/payments/webhooks/stripe`. Subscribe to: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `refund.updated` (or `charge.refund.updated`).

## Rollout (the Stripe adapter is NOT yet verified against a real account)
The signature scheme and request shapes follow Stripe's documented API and are covered by unit tests with injected HTTP, but no call has been made to Stripe from this code. Before any customer pays:
1. Staging: Stripe **test mode** keys, `PAYMENT_PROVIDER=stripe`, `PAYMENTS_MODE=optional`. Run `stripe listen --forward-to https://<staging>/v1/payments/webhooks/stripe` (or register the endpoint) and use its signing secret as `STRIPE_WEBHOOK_SECRET`.
2. Pay a test order with card `4242 4242 4242 4242`. Expect `paymentStatus = paid`, one ledger row, `GET /v1/ops/queues` with `dead: 0`.
3. Refund it partially, then fully; expect `partially_refunded` then `refunded` and matching negative ledger rows.
4. Replay the same event from the Stripe dashboard: expect no second ledger row (`duplicate: true`).
5. Pay a test order, block the webhook, and run `POST /v1/payments/reconciliation/run`: expect `healed: 1`.
6. Confirm Stripe's amounts for your currency match `MONEY_CURRENCY` minor units (zero-decimal currencies such as JPY, and special cases, must be checked by you).
7. Production: live keys, `PAYMENTS_MODE=optional`, a handful of real small orders, then `required` once cash-on-delivery is handled (see gaps).

## Operating
| Need | How |
|---|---|
| Is money reconciled? | `GET /v1/payments/reconciliation` (owner/admin/manager): `cleanStreakDays`, last run, open issues. The 14-day exit criterion reads `cleanStreakDays` |
| Run it now | `POST /v1/payments/reconciliation/run {"hours": 48}` (owner/admin). It also runs nightly at 02:50 UTC from the worker; the window ends 5 minutes ago |
| Resolve an issue | `POST /v1/payments/reconciliation/issues/:id/resolve {"note": "…"}` (owner/admin) |
| Refund | `POST /v1/payments/:id/refunds {"amountMinor": 500, "reason": "…"}` with `Idempotency-Key` (owner/admin). Omit the amount for everything still refundable |
| Payments of an order | `GET /v1/orders/:id/payments` |

Issue kinds: `missing_locally` (provider has a paid charge we have no record of), `missing_at_provider`, `status_mismatch`, `amount_mismatch` (webhook or listing disagrees: the payment is left unchanged until a person looks), `refund_mismatch`, `stale_created` (a checkout never got a provider reference), `ledger_mismatch`, `duplicate_charge` (customer paid twice: refund one), `orphan_event` (a webhook for a payment we cannot find after 10 retries). The first seven clear themselves when the next run no longer sees them; `duplicate_charge` and `orphan_event` wait for a person.
Automatic repair is limited to one case: the provider says paid and our webhook was lost. It is applied as a normal, idempotent `payment.succeeded`.
A log line `payments.reconciliation_issues` at error level is written whenever issues are open after a run (Sentry picks it up).

## Known gaps
* **No cash on delivery / manual payment.** `PAYMENTS_MODE=required` blocks confirmation of every unpaid order, including cash orders; use `optional` until a payment-method field exists.
* No customer checkout UI or admin payments page yet (API only), and therefore no browser end-to-end test.
* One payment provider adapter (Stripe Checkout). Others implement `PaymentProvider` (`payment-provider.ts`); regional wallets (e.g. bKash/SSLCommerz in Bangladesh) are not covered by this adapter and Stripe availability for your business location must be checked by you.
* Provider fees and payouts are not in the ledger (charges and refunds only), so reconciliation does not tie to bank deposits.
* Disputes/chargebacks are not handled (`charge.dispute.*` events are ignored).
* Partial captures, tips, multi-currency orders and saved cards are out of scope.
* Reconciliation lists charges by creation time; a payment completed more than 48 h after creation is only seen if you run it with a larger `hours`.
* If a refund is marked failed locally and the provider later reports it succeeded, the ledger records it but the reservation arithmetic is clamped at zero; reconciliation's `refund_mismatch` will show it.
