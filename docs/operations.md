# Operations

## Deploy

Vercel deploys this Next.js project. Install from the lockfile and require CI checks before merging. Configure production services from `.env.local.example` plus the [recorded migration status](migration-status.md); example defaults are not a production configuration snapshot.

The admin credential must be at least 16 characters. If an existing deployment uses a shorter one, rotate `ADMIN_PASSWORD` before deploying the strengthened authentication check. Generated credentials from `admin:setup` already meet this requirement. Changing the password invalidates existing sessions.

## Scheduled jobs

`vercel.json` is the scheduling source of truth. All endpoints require `CRON_SECRET`. The retired GitHub abandoned-cart workflow called a nonexistent route and is removed.

| Job | Cadence | Purpose |
| --- | --- | --- |
| `restock-confirmations` | Minutes 0 and 30 | Retry backstop for the restock confirmation outbox (signups send inline) |
| `order-notifications` | Minutes 2 and 32 | Retry backstop for the order-confirmation outbox (normally sent straight after payment processing); offset so it delivers emails queued by the `paystack-events` backstop while Neon is still awake |
| `conversation-cleanup` | Daily 03:30 UTC | Saved-conversation retention |
| `paystack-events` | Minutes 0 and 30 | Backstop for the durable event worker (normally run straight after webhook/callback ingestion); no-op in legacy mode |
| `paystack-discovery` | Minutes 0 and 30 | Provider discovery; no-op in legacy mode |
| `paystack-reconcile` | Hourly, minute 0 | Payment reconciliation; no-op in legacy mode |
| `inventory` | Minutes 0 and 30 | Reservation maintenance; expired 60-minute holds are released within 30 minutes of expiry |
| `checkout-followups` | Minutes 0 and 30 | Checkout follow-up processing (owner notice 30–60 minutes after inactivity) |
| `cart-emails` | Minutes 0 and 30 | Eligible cart-email sequence |
| `review-requests` | Daily 08:00 UTC | Review invitations |
| `email-audit` | Daily 06:00 UTC | Missing confirmation audit |
| `review-rewards` | Hourly, minute 0 | Review rewards |
| `review-rankings` | Minutes 0 and 30 | Background ranking |
| `review-cleanup` | Daily 03:30 UTC | Review cleanup |

Check the configured Vercel plan supports these frequencies. Feature switches still control whether eligible work runs.

Every store is on Neon, so every job except the Redis-only ones queries it. Neon scales to zero after 5 idle minutes, so any Neon job running more often than about every 10 minutes keeps compute on permanently (≈$30/month in December 2026, when several jobs ran every 1–10 minutes). Jobs therefore share one wake-up at minutes 0 and 30 (order notifications follow at 2 and 32, inside the same idle window). Customer-facing latency comes from inline work instead: the webhook and checkout callback run the payment worker and then the order-notification outbox straight after responding, and restock signups send their confirmation directly. Keep new Neon jobs on these minutes, and process anything urgent inline rather than adding a frequent cron.

## Common operations

- Shipping: `/admin`, or `npm run email:shipping` with the documented script arguments.
- Admin setup: `npm run admin:setup` writes the generated credential to private local files.
- Google feed: `npm run reviews:google`; see [feed instructions](google-product-reviews.md).
- Database migration: `npm run db:migrate` applies versioned migrations. Never edit applied SQL or delete `drizzle/meta/` as cleanup.

Review private shipping/campaign receipts before retrying a send. Ambiguous accepted provider calls must not be replayed blindly.

## Storefront/preorder changes

`lib/salesMode.ts` controls advertised mode, price and campaign date. `lib/pricing.ts` calculates current totals while preserving historical pricing versions. Batch allocation logic in `lib/inventory/preorders.ts` and `lib/inventory/purchaseStore.ts` still owns historical promises.

When changing a campaign: update current copy/date/price coherently, run pricing/preorder/stock tests, check product/cart/checkout messaging, and verify stock configuration. Turning off preorder display does not erase paid preorder obligations or mean a shipment has arrived. Receive stock through the existing fulfilment workflow.

## Performance and failures

Use Vercel Speed Insights for production LCP, INP and CLS on home/product/checkout. Compare mobile p75 before and after deployment. Browser tests record deterministic request behavior; they do not substitute for production field data.

Inspect failed cron responses, payment manual-review records, and email-audit issues. Keep tokens/customer payloads out of logs. Route-level error pages provide retry/navigation without exposing internal error messages.
