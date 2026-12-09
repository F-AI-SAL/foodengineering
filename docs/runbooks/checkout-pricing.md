# Checkout and pricing runbook (Phase P3)

## The new flow
1. `POST /v1/checkout/quotes` (public, throttled; sign-in optional)
   ```json
   { "items": [{ "menuItemId": "<uuid>", "quantity": 2 }],
     "fulfilment": { "type": "delivery", "address": "1 Main St" },
     "couponCode": "SAVE10" }
   ```
   The server prices from the catalogue and returns `{ id, expiresAt, currency, lines, subtotalMinor, deliveryMinor,
   discountMinor, totalMinor, applied, couponApplied, pricingVersion }`. Amounts are integers in minor units.
   Prices, totals and identity are not accepted from the client: extra fields are rejected with 400.
2. `POST /v1/orders` with `{ "quoteId": "<id>" }`, header `Idempotency-Key: <uuid>`, and a customer session.
   One transaction consumes the quote, re-checks the catalogue, redeems coupons atomically and creates the order.

| Status | `code` | Meaning |
|--------|--------|---------|
| 404 | | quote unknown, or belongs to someone else |
| 409 | `quote_consumed` | quote already used (replaying the same Idempotency-Key returns the original order) |
| 409 | `quote_stale` | a price changed or an item became unavailable since the quote; request a new quote |
| 409 | `coupon_exhausted` / `coupon_user_limit` | limit reached between quote and order; nothing was changed, re-quote without the coupon |
| 410 | `quote_expired` | older than `QUOTE_TTL_SECONDS` (default 10 minutes) |
| 422 | `items_unavailable` | unknown or unavailable menu items (listed in `unavailable`) |

## Configuration
* `Setting` row `checkout`: `{ "deliveryFeeMinor": 250 }` is the flat delivery fee (default 0). Changing it affects new quotes only.
* `PRICING_AUTHORITY` for the **legacy** `POST /orders`: `shadow` (default) | `enforce` | `legacy`.
* `QUOTE_TTL_SECONDS`.

## Rolling out `enforce` on the legacy endpoint
1. Run in `shadow` for a while. Every order whose client prices differ from the catalogue, or whose item names do not
   match exactly one available menu item, logs `order.pricing_shadow_diff`. Search the logs for it.
2. Fix the clients behind those lines (or accept that those orders will be rejected).
3. Set `PRICING_AUTHORITY=enforce`: client prices are ignored, unknown or ambiguous names return `422 items_unresolved`,
   and the flat delivery fee applies. Roll back by setting it to `shadow`.
4. After clients have moved to the quote flow, the legacy endpoint can be removed (announce a date first).

## Behaviour changes
* `POST /pricing/preview` (admin) is now typed and **read-only**. It used to write redemption rows when `orderId` was passed;
  `orderId` is now rejected.
* Coupon limits are enforced with atomic counters at order time (`Coupon.redeemedCount`, `CouponUsage`). Counters were
  backfilled from existing redemptions by the migration.
* A discount can no longer exceed what is charged: quotes cap it at subtotal + delivery, so `total = subtotal + delivery - discount`.
  (The legacy engine reported discounts larger than the order with a total of 0.)
* The pricing rules themselves are unchanged. They were extracted into a pure function and pinned by 70 golden scenarios
  (`apps/api/test/golden`). If you change a rule deliberately, bump `PRICING_VERSION` and regenerate the goldens with
  `UPDATE_GOLDEN=1 npx jest --config jest.integration.config.ts test/integration/pricing-golden`, and review the diff.

## Known gaps
* **No guest checkout.** `POST /v1/orders` needs a signed-in customer because `Order.customerId` is required. A guest can
  get a quote and then sign in to place it. A `guestKey` is reserved on the quote table for later.
* **Segment-targeted offers do not apply to quotes.** Nothing resolves a customer's segments yet; quotes price with no segments.
* **Promotion budgets are not atomic.** A promotion's budget is still checked at quote time from summed redemptions, so a burst
  of orders can overshoot a budget slightly. Coupon limits do not have this problem.
* **`UNIQUE (couponId, orderId)` on `Redemption` was not added.** Historical rows may contain duplicates and a partial index
  cannot be expressed in the Prisma schema without breaking the drift check. Single redemption per order is guaranteed
  by the single-use quote instead (`Quote.orderId` is unique and consumption is conditional).
* **Legacy `POST /orders` still takes `customerId` from the request body** (anyone can order as anyone). That endpoint
  goes away when clients move to the quote flow.
* **Weekday rules use the server's timezone while time windows use UTC** (existing behaviour, now pinned by tests). Run the API in UTC.
* No customer checkout UI exists in the web app yet, so there is no browser end-to-end test for this flow.
