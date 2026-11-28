# Phase 7 — inventory and discount ledgers

Status — **28 November 2026:** coupon-ledger implementation is a **local candidate,
not yet applied or selected in production**. Inventory, preorders, coupons and
vouchers still use Redis. See [current migration status](../../migration-status.md).

## Coupon slice

This independently scoped slice preserves coupon codes, whole-rand public DTOs,
limits, activation/minimum quantities, reservations, redeemed counts and distinct
customer-use counts. SQL stores discount amounts in integer ZAR minor units;
legacy timestamps/references absent from reservation records remain unknown.

- `COUPON_STORE=postgres` requires SQL orders and durable payment processing;
  previews cannot use production SQL. `COUPONS_PAUSED` fences mutations.
- A paused coupon ledger also fences checkout **before allocating stock**.
  Pausing only coupon reservation would otherwise strand fresh stock holds.
- SQL constraints enforce valid amounts and nonnegative counts bounded by each
  coupon's usage limit. Permanent unique environment/reference-hash reservations
  prevent cross-coupon re-use. Per-reference advisory locks plus coupon row locks
  serialize reservation, payment commit and release.
- Duplicate paid callbacks cannot increment redemption/customer counts again.
  Releases cannot undo paid use or reuse a released reference. Existing holds
  retain the original behavior across deactivation and minimum changes.
- `migration:coupons` is offline by default. Source indexes, code identities,
  reservations and distinct customer sets must reconcile exactly; unknown scopes,
  orphan records, counter differences and terminal/limit resets are quarantined.
  Imports never invoke payment, stock, reward or email processing.
- Reconciliation requires an exact previous checkpoint/target and an explicit
  pause. Initial imports cannot run once SQL is selected. Newer application writes
  cannot be overwritten or balances reset by reimporting an old capture.

The fresh **20:01 UTC** read-only capture has **three coupons across two explicit
live/test namespaces and one released reservation**, with zero held/redemptions
and zero quarantines. Plan:
`ff870e702d58265ff25439540c711a285cd323202f546ad61b3b3c71189eae1f`.
The local full suite passes **1,059 tests, 32 skipped**, and full lint passes.
Migration `0010_coupon_ledger` is unapplied; clean build, actual Neon validation,
bulk verification and the separate paused cutover are still required.

## Cutover dependencies

Before final reconciliation, pause coupon mutations/checkout and payment
processing, retain SQL payment ingestion, drain old invocations and verify the
superseded deployment is fenced. Keep all existing SQL authorities unchanged.
Select coupon reads/writes together while paused; resume only after exact private
DTO/counter and pause/authentication checks pass.

After SQL writes, do not flip back to Redis or promote old source. Pause affected
mutations, reconcile/roll forward and verify before resuming. No source-key
retirement is approved by this slice.

## Still outstanding

- Inventory/preorder capacities, batches, allocations, reservations and receipt of
  stock, with concurrency and late-payment invariants.
- Voucher codes/rewards, expiry, holds, single redemption and campaign creation
  dependencies. Existing source expiries must not restart on import.
- Remaining Phase 6 followup/cart/campaign consent, links and notification jobs.
- Controlled real-provider write-lifecycle acceptance, monitoring and recovery/
  post-write rollback exercises. Read checks and synthetic tests do not prove
  these gates.
