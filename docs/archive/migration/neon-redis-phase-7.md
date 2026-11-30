# Phase 7 — inventory and discount ledgers

## Inventory cutover evidence — 30 November 2026

Candidate `45d6956fe9c35c3af92f2d02cc054f99bc0332f9` passed a pinned,
credential-free production build, TypeScript, lint and **1,224 tests / 32 skipped**.
Migration `0016` is applied. Actual Neon contention checks used an isolated
synthetic schema, then removed only that owned schema: eight competing
transactions produced one stock winner; stock/coupon commit, invalid-total and
mismatched-discount rollback, concurrent paid replay and preorder release passed.
No customer rows or providers were touched by those tests.

Paused deployment `dpl_CauNRbE9QUPe3wM3hT3gj2SafUoh` passed live acceptance
at **17:08:44 UTC**. Checkout, stock writes and dependent workers were effectively
paused, the predecessor was fenced, and signed SQL webhook ingestion stayed
open with duplicate requests persisted once. Existing SQL authorities and exact
review/cart feature-flag bytes were preserved; review requests remain disabled.

After a **353.084-second** drain (verified predecessor maximum **300 seconds**),
the final encrypted inventory capture imported exactly:

- **281 allocations across three namespaces**, with original payloads.
- **Three available-stock rows and seven preorder batches**.
- **One legacy stock-commit guard and one correction marker**, without replay.
- Live available stock **0 green / 0 cream**, December remaining capacity
  **146 green / 100 cream**; the four newly allocated green units were not reset.
- The isolated local-preorder-test namespace retained `paymentMode=none` and its
  old hold, with no automatic expiry or live/test financial ownership.

All three namespace checkpoints and exact verification passed. A separate
post-import source capture matched the imported records exactly. Only inventory
tables and their import checkpoints were written; no stale financial-state
reimport occurred. Final plan:
`d325b4d4d06d71ced763607c1e3f995052de488f41a87f4fc4a5f5b106b5a332`.

The encrypted pre-cutover SQL before-image contains **54 tables / 36,168 rows**.
A disposable PostgreSQL restore passed exact SQL-record comparison across all
tables, including financial/accepted-message history and external-file
references, without source writes or provider actions. This does **not** verify
Neon provider point-in-time recovery; that accepted risk remains tracked.

Selected SQL deployment `dpl_C2RVQDS1YSPzmEnFfdSMAAxcu8v3` passed paused
acceptance at **17:17:45 UTC**. Checkout and affected workers resumed on
`dpl_G4yEJb73n2WHTvZ8X6XhXFbNqKqU` at **17:19:14 UTC**; live SQL acceptance
passed at **17:19:40 UTC**, with all pauses false. Normal admin/privacy,
storefront, selected SQL reads and exact flag preservation passed.

Initial read-only monitoring confirms **146 remaining + 4 active green
promises = 150**, and **100 remaining cream**, with zero available stock. The
live namespace has 199 paid, 75 expired and four released allocations; the local
namespace retains two paid and one held allocation. The existing payment
manual-review case predates this cutover and is unchanged; the only pending
event is the inert nonpayment migration probe. Nothing was retried to clear it.

All durable-business domain selectors now use Neon. Controlled real-provider
lifecycle acceptance, extended monitoring and provider recovery remain tracked.
No Redis retirement or provider-file cleanup is authorised.

**30 November recovery:** an intervening Git deployment omitted the migration
adapters while opening R550 / 15 December preorders. Coordinated source recovery,
drained reconciliation and live acceptance completed at **06:33 UTC** with all
original pauses false and the December offer/capacity preserved. See the
[current recovery record](../../migration-status.md#source-recovery-complete--30-november).
The isolated inventory draft was not deployed or applied.
The approved recovery was published to `origin/main` as `e357508`; its normal
Git production deployment passed live acceptance at **06:44 UTC**.

Status — **28 November 2026, 20:32 UTC:** coupons are **live on Neon**.
Inventory and preorders still use Redis. Cart/vouchers completed on 29 November
at 17:11 UTC; see the later slice below.
See [current migration status](../../migration-status.md).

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
Committed source `d811766` passes **1,059 tests, 32 skipped**, full lint and a
clean credential-free production build/TypeScript. Migration
`0010_coupon_ledger` is applied (eleven applied migrations total).

- The actual captured plan passed disposable PostgreSQL import/reimport/exact
  verification: three coupons, one released reservation, no active holds or
  redemptions, zero mismatches.
- Actual Neon concurrency validation ran eight competing reservations against a
  single-capacity synthetic **test-namespace** coupon: exactly one succeeded.
  Duplicate paid commits counted once; releasing a paid reservation was a no-op.
  All exact owned synthetic coupon/reservation/customer rows were cleaned up;
  no live-namespace data or providers were touched.
- The two source namespaces have been bulk imported without replaying holds,
  payment commits or releases. Separate paused source/target reconciliation,
  private acceptance and selection/resume subsequently passed.
- Exact bulk verification passed: three coupons, one released reservation, zero
  mismatches. Normal-login baseline/private-no-store/401 acceptance passed.
- Paused deployment `dpl_CT1PJB2c6eVgn3qPnS9q4yo3fXj2` ready at
  **20:16:28 UTC**. Checkout is fenced before stock allocation; coupon/order
  mutations and payment workers are paused, while SQL ingestion stays available.
  Other SQL authorities remain unchanged. Exact Redis DTO/pause/old-deployment
  fencing checks passed at **20:17 UTC**.
- A signed unsupported probe was acknowledged twice but stored once, with zero
  attempts while paused; invalid signatures returned 401. No payments, holds,
  redemptions or messages were replayed.
- Actual predecessor deployment metadata confirms a **300-second** maximum
  function timeout; the final capture requires a **330-second** minimum drain.
  Final capture followed a **405.22-second** drain: source unchanged, both
  namespaces checkpointed, zero inserted/reconciled rows and zero mismatches.
- Paused SQL deployment `dpl_ADKmrraYpgDPYBWp4RiWNVWmH3uD` passed exact
  DTO/authentication/privacy and financial-pause acceptance at **20:30 UTC**.
  Resumed deployment `dpl_9DQzruwLotLTmAZM9o3tH8ycyhSG` became ready at
  **20:31:40 UTC**; live acceptance passed at **20:32 UTC**. All migrated-domain
  pauses are false. Local operator flags match; ordinary test payment credentials
  were not changed. No historical financial actions were replayed.

## Cutover dependencies

Before final reconciliation, pause coupon mutations/checkout and payment
processing, retain SQL payment ingestion, drain old invocations and verify the
superseded deployment is fenced. Keep all existing SQL authorities unchanged.
Select coupon reads/writes together while paused; resume only after exact private
DTO/counter and pause/authentication checks pass.

After SQL writes, do not flip back to Redis or promote old source. Pause affected
mutations, reconcile/roll forward and verify before resuming. No source-key
retirement is approved by this slice.

## Historical remaining scope after the coupon cutover

- Inventory/preorder capacities, batches, allocations, reservations and receipt of
  stock, with concurrency and late-payment invariants.
- Voucher codes/rewards, expiry, holds, single redemption and campaign creation
  dependencies. Existing source expiries must not restart on import.
- Remaining Phase 6 followup/cart/campaign consent, links and notification jobs.
- Controlled real-provider write-lifecycle acceptance, monitoring and recovery/
  post-write rollback exercises. Read checks and synthetic tests do not prove
   these gates.

The inventory/voucher and communication implementations listed above have since
been cut over; the 30 November evidence at the top governs current authority.

## Cart/voucher slice — live on Neon, 29 November

Production cart campaigns and vouchers **use Neon**. The coupled
`CART_EMAIL_STORE`/`VOUCHER_STORE` SQL implementation is selected. Migrations
`0014_cart_voucher_ledger` and `0015_cart_receipt_bindings` are applied (16 total).

- SQL campaign creation atomically writes its voucher, campaign, recovery and
  unsubscribe links, frozen first message and queue entry. Claims recheck current
  consent, lead version, suppression, due time and campaign generation.
- Original expiry and legacy provider idempotency identities are preserved.
  Accepted receipts remain permanent replay guards after their body is redacted.
  Old unresolved receipts cannot become fresh send attempts in a later campaign.
- Voucher reserve/commit/release uses permanent environment/reference identities
  and row locks. Paid uses cannot be released; imported missing-body pointers
  remain unknown, not spendable, releasable or automatically reissued balances.
- Checkout is fenced before stock allocation while vouchers are paused. SQL
  cart/voucher selection requires SQL orders, payment events and followups;
  previews and mixed authorities fail closed. Thank-you suppression reads use
  selected persistence with explicit live ownership.
- Fresh **16:46 UTC** encrypted read-only capture: **206 keys**, zero unstable
  records, **24 campaigns, 103 links (four recovery/99 unsubscribe), 56 receipts
  (55 accepted/one held), 19 voucher bodies, 16 paid reservations and four unknown
  pointers**. No namespaces were guessed and no quarantine was required.
- Disposable PostgreSQL rehearsal imported/reimported and exactly verified this
  plan with zero mismatches; all 75 unsubscribe links without campaign bodies
  survive. Voucher/recovery DTOs match; zero providers or source writes.
  Plan: `2d3fa774fdbfd3b5af788e1915745306d011727041391bd2b8e7e564cee3e35a`.

- Committed candidate `772acc2` passed **1,170 tests, 32 skipped**, full lint,
  clean credential-free production build and TypeScript. Actual Neon testing
  with eight independent transactions produced one campaign, one send claim and
  one single-use voucher reservation. Duplicate paid commits did not spend again;
  exact owned synthetic rows were cleaned without touching live data/providers.
- Inactive bulk import/exact verification passed. Paused Redis deployment
  `dpl_76C2muvTWsSxQEyjCAcnDqEiY6LX` was ready **16:59:26 UTC**. Checkout and
  affected workers were paused while signed SQL ingestion remained open; duplicate
  unsupported probes persisted once with zero attempts, and bad signatures failed.
- Actual predecessor metadata confirmed a **300-second** maximum function timeout.
  Final read-only capture began after **420.249 seconds**, with all 206 records
  unchanged. One checkpoint matched; zero insertions/reconciliations/mismatches.
- Paused SQL deployment `dpl_3ybVK9db7mBrAwJTfkn5Jm47enRc` passed exact DTO,
  recovery-page, normal-login/privacy, worker pause and old-deployment fencing
  checks. Resumed deployment `dpl_JDzAxWG9qjk7REYCyffrkh6d7FLJ` was ready
  **17:10:30 UTC**, with live acceptance passing at **17:11 UTC**.
- Other authorities and feature flag bytes are unchanged; review requests remain
  disabled. All migrated-domain pauses are false and local operator flags match.
  No provider calls, messages, rewards or financial actions were replayed.

At the end of the 29 November cart/voucher slice, inventory/preorders and the
shared stock/discount transaction remained outstanding. They were completed on
30 November as recorded above. No Redis retirement or provider-file cleanup is
authorised.

## Historical inventory draft — 30 November morning, not yet selected

The combined December/recovery candidate preserves all three stock namespaces.
The original local-preorder-test hold remains isolated with no live/test payment
ownership or automatic expiry. Reviewed batch identities now include October,
November and December; a missing capacity row is never seeded from defaults.

The fresh capture has **16 keys**, **280 allocations**, **three available-stock
rows**, **seven batches**, **one legacy stock-commit guard** and **one correction
marker**, with zero quarantines. Live available stock remains **zero**;
December capacity remains **150 green / 100 cream**, not a recomputed balance.
The marker and seven old stock-only allocation shapes are retained without
replaying the correction or inventing missing preorder fields.

Disposable PostgreSQL import/reimport/exact verification passes. All 200 paid
allocations stay idempotent with balances unchanged. A new synthetic December
reserve/release is rolled back and exact source verification still passes.
Plan: `803b74bfde4ecae3adaccc245309d5a7e52b77cf44a64e01df18551217354279`.

Runtime SQL routing includes availability, allocation/fulfilment reads, email
audit reads, batch receipt, legacy stock operations and verified expiry.
Shared stock/coupon/voucher transactions roll back partial financial changes;
missing/mismatched metadata and unknown voucher outcomes cannot silently release
or spend only half an allocation. Mutations fail closed under inventory/order
pauses; previews cannot select production inventory SQL. Tests, clean committed
build, actual Neon validation/import and gated cutover must finish before
`INVENTORY_STORE=postgres` could be selected. At that morning checkpoint, migration
`0016` was unapplied; the completed cutover evidence above supersedes these gates.
