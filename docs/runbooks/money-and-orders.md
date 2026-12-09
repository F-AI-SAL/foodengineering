# Money, idempotency and order state runbook (Phase P2)

## What changed
* **Minor units (expand phase).** Every money column has an integer twin (`MenuItem.priceMinor`, `Order.*Minor`,
  `OrderItem.unitPriceMinor/lineTotalMinor`, `Coupon.valueMinor/valueBps/minPurchaseMinor/maxDiscountMinor`,
  `Redemption.discountAmountMinor`) plus `Order.currency`. New writes fill both. **Reads still use the decimal
  columns and API responses are unchanged**; switching reads and dropping the decimals is a later, separate step.
  Percent coupons store basis points in `valueBps` (12.5% = 1250); fixed coupons store `valueMinor`.
* **Currency.** `MONEY_CURRENCY` (default `USD`) selects the exponent. Set it to the shop's real currency *before*
  the backfill: legacy orders are stamped with it. The default is a placeholder, not a statement about the shop.
* **Idempotency.** `POST /orders` honours an optional `Idempotency-Key` header (16-128 chars of `A-Za-z0-9_-`; a UUID is
  ideal). Same key + same body replays the first response (`Idempotent-Replayed: true`); same key + different body is
  `422`; a concurrent duplicate is `409` with `Retry-After`; a failed request releases the key. Keys live 24 h.
  `Order` also has a unique `(customerId, idempotencyKey)` as a backstop. Kill switch: `IDEMPOTENCY_ENABLED=false`.
* **Order events.** Every status change writes an `OrderEvent` in the same transaction; `GET /orders/:id/events`
  returns the history. Transitions are validated against the table in `src/orders/state/order-state.ts`
  (going out for delivery needs an assigned rider). `PATCH /orders/:id/status` accepts an optional `reason`.
* **Input validation tightened** on `POST /orders`: quantity must be an integer 1-1000, price 0-1,000,000, 1-100 items.
  Fractional/negative quantities used to be accepted.

## Rollout
1. Deploy. The migration is additive and backfills one synthetic `OrderEvent` per existing order.
2. Set `MONEY_CURRENCY`. Run the backfill once (it also runs nightly at 02:30) and check the result:
   ```bash
   cd apps/api && npx ts-node -r tsconfig-paths/register scripts/money-backfill.ts
   ```
   It prints rows updated per table and the verification report. `ok: true` is the goal.
3. Validate the money invariant once the backfill is clean (takes a brief scan, no long lock):
   ```sql
   ALTER TABLE "Order" VALIDATE CONSTRAINT "Order_total_minor_consistent";
   ```
   If it fails, find the rows: `SELECT id FROM "Order" WHERE "totalMinor" <> "subtotalMinor" + "deliveryFeeMinor" - "discountTotalMinor";`
4. Leave `ORDER_STATE_MODE=warn` and watch the logs for `order.illegal_transition`. Also look at events whose
   `reason` starts with `warn:`:
   ```sql
   SELECT "orderId","fromStatus","toStatus","createdAt" FROM "OrderEvent" WHERE reason LIKE 'warn:%' ORDER BY "createdAt" DESC;
   ```
   When staff workflows no longer produce illegal moves, set `ORDER_STATE_MODE=enforce`.
5. Money verification (`money.verify` log line, error level on failure) should be clean for 7 consecutive nights
   before anyone plans the contract step.

## Rollback
* `ORDER_STATE_MODE=warn`, `IDEMPOTENCY_ENABLED=false`: immediate, no deploy needed beyond a config change.
* Nothing was dropped or rewritten: decimal columns are still the source of truth for reads.

## Known gaps (not part of this phase)
* Order creation still trusts client-supplied prices. Server-side pricing is the next phase.
* The outbox event for status changes is not written yet; the `OrderEvent` row is the record.
* Admin UI does not yet display the `allowed` list from a 409; it shows a generic failure.
