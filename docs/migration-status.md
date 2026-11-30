# Storage migration status

Last production verification: **30 November 2026, 17:20 UTC**.

## Inventory cutover complete — 30 November 2026

Production `dpl_G4yEJb73n2WHTvZ8X6XhXFbNqKqU`, pinned source `45d6956`, is
live with `INVENTORY_STORE=postgres` and every affected pause false. Checkout and
workers resumed at **17:19:14 UTC**; live acceptance passed at **17:19:40 UTC**.
The **R550 / 15 December** offer and original feature-flag bytes are unchanged;
review requests remain disabled. All durable-business store selectors now use Neon.

After a **353.084-second drain**, final import/exact verification preserved **281
allocations across three namespaces, three stock balances, seven batches, one
legacy commit guard and one historical correction marker**. A second capture
proved the source unchanged after import. The local-preorder-test hold retains
no live/test financial ownership or automatic expiry. Live available stock is
**0 / 0**; remaining December capacity is **146 green / 100 cream**, preserving
the four newly allocated green units rather than resetting opening capacity.
No historical payments, messages, rewards or other provider actions were replayed.

Paused Redis/SQL and live SQL acceptance passed normal admin authentication,
privacy, storefront, exact selected inventory, effective worker/stock fences,
old-deployment protection and durable signed webhook ingestion. Initial live
monitoring confirms the capacity invariant, namespace ownership and all selectors/
pauses. One unchanged pre-existing payment manual-review case remains held;
the only pending event is the inert migration probe, not a customer payment.

The clean committed archive passes **1,224 tests, 32 skipped**, lint, production
build and TypeScript without credentials. Migration `0016` is applied. Actual
Neon contention passed in an isolated owned schema, which was then removed;
no production customer rows were modified by those tests. Eight competing stock
transactions produced one winner; shared discount/stock rollback and duplicate
paid transitions passed.

An encrypted repeatable-read before-image contains **54 tables / 36,168 rows**.
Its disposable in-memory PostgreSQL restore passed exact record comparison for
every table, preserving file references and accepted/financial history without
provider calls. This is an application-backup rehearsal, **not verified Neon
provider recovery**. The accepted provider-recovery risk remains outstanding.

## Source recovery complete — 30 November

Production `dpl_CB9sL9v5bcHWAfH4jvGqY9KU7tGU`, Git source `e357508`, restores the
guarded SQL adapters and preserves the **R550 / 15 December** storefront.
All original store selectors remain SQL and all 13 recovery pauses are false.
Review-request and cart enablement flags retain their exact original values;
review requests remain disabled. Live normal-login/privacy, checkout and
storefront checks passed at **06:33 UTC**, then again on the published Git
deployment at **06:44 UTC**.

An intervening Git deployment of `fa42e44` at **29 November 21:03 UTC** omitted
the locally retained migration commits. That source could write old Redis paths
despite SQL environment flags. The owner approved coordinated recovery and
paused other deployments. An isolated recovery worktree combined both December
storefront commits with the migration history; the unfinished inventory draft
was not included or deployed.

- Paused combined-source deployment `dpl_CtoTtjTZukBmyHy5hdgS23doWoGB` became
  ready at **06:10:41 UTC**. Stock mutation/expiry guards also respect the order
  pause. Authentication, effective worker/financial pauses, old-deployment
  fencing and open/deduplicated signed SQL ingestion were verified.
- Final encrypted Redis capture began after a **366.156-second** drain
  (actual predecessor maximum **300 seconds**). An encrypted, repeatable-read
  SQL snapshot retained 49 tables/30,549 rows as recovery evidence, not a claim
  of verified provider recovery.
- Previously imported conversations and 422 accepted order receipts are unchanged.
  Newer SQL-only records were preserved: one conversation, two order receipts,
  four restock signups and four accepted restock jobs. Coupons, cart/vouchers,
  thank-you campaign history and review outreach/history matched exactly.
- The owner specifically approved the newly discovered **30 November ~05:24 UTC**
  unnamespaced checkout lead and its delivered owner notice as live. Recovery
  added only that lead, already-accepted notice and customer due entry, retaining
  original consent, delivery evidence, due time and expiry. This is not blanket
  approval of future unnamespaced records.
- The newer audit snapshot was reconciled against actual SQL receipts, removing
  one stale-Redis false positive while retaining its original run time and all
  handled markers. Raw source/SQL evidence remains encrypted.
- The transaction checked **25 protected SQL tables** against the captured
  before-image; all other newer SQL records and permanent accepted guards remain
  unchanged. Exact post-write checkpoint verification passed.
- Resumed at **06:31:19 UTC**, with live acceptance at **06:33 UTC**. No historical
  messages, payments, refunds, rewards or other provider actions were replayed.

The owner approved publishing the reconciled migration/December history to
`origin/main`; the fast-forward push and its automatic Git production deployment
completed and passed live acceptance. Never deploy a branch
missing these migration adapters merely because SQL flags are configured.
The merged recovery source passes **1,174 tests, 32 skipped**, lint and a
credential-free production build/TypeScript, including current December pricing,
historical payment snapshots and stock mutation pause checks.
At recovery completion, inventory/preorders remained Redis-owned and December
opening capacity was **150 green / 100 cream**. See the maintenance-window and
fresh-capture records above/below for subsequent progress; never reset capacity
to that opening balance after new allocations.

## Inventory candidate and pre-cutover evidence

The candidate was merged with the verified December recovery source before
the final cutover. A disposable
PostgreSQL rehearsal exactly imported/reimported **280 allocations across three
namespaces, seven batches, one legacy stock-commit guard and one historical
correction marker**. All **200 paid allocations** remained idempotent without
changing balances. A synthetic December reserve/release transaction was rolled
back and exact verification still passed; zero source writes/providers.

Shared SQL stock/coupon/voucher transactions now cover reserve, commit and
release, including missing/mismatched discount metadata and unresolved imported
voucher pointers. Receipt, reallocation and expiry retain original promises;
only verified failed/abandoned payments can expire a due hold. Actual Neon
concurrency, clean committed build, final paused import, selected-store acceptance
and resume have all passed.

At **16:57 UTC**, a fresh encrypted read-only inventory capture/rehearsal
preserved **281 allocations**, including **201 paid** allocations, and current
December remaining capacity **146 green / 100 cream**. The original 150-green
opening capacity must not overwrite the four units now allocated. Import,
reimport, exact verification, paid idempotency and a rolled-back synthetic
reserve/release all passed without source writes or provider actions.
Missing December capacity in older test/local namespaces fails closed for new
December checkout without seeding a row; historical November operations remain
available against their original batch and ownership.

**Cart/voucher cutover complete:** source `772acc2`, deployment
`dpl_JDzAxWG9qjk7REYCyffrkh6d7FLJ`. All 206 source records match: 24 campaigns,
103 links, 56 receipts and 19 voucher bodies plus four unresolved reservation
pointers. SQL retains 16 paid reservation guards and holds the one ambiguous send.
Resumed **17:10:30 UTC** after a **420-second** drain and unchanged-source
reconciliation. Live acceptance passed; all migrated-domain pauses are false.
No historical providers/actions were replayed. Inventory/preorders remain Redis.

**Review outreach/history cutover complete:** source `19be033`, deployment
`dpl_BAwXx1vX5scc7YaX8JoAszVDciSV`. Its 55 accepted outreach receipts and
110 campaign-history rows are live on Neon. Resumed **16:10:38 UTC**; exact
selected-store DTO/authentication/privacy checks passed at **16:12 UTC**.
The existing request feature flag remains unchanged and disabled; no historical
backlog was enabled. All migrated-domain pauses are false.

**Thank-you campaign-history cutover complete:** source `85fb47e`, deployment
`dpl_AWvGUpoa4ZPFBP4VknwRPmLT7MG5`. Its 75 accepted recipient receipts and
permanent daily attempt counter are live on Neon. Resumed **12:00:16 UTC**;
selected-adapter DTO and normal-admin acceptance passed at **12:00 UTC**.
All migrated-domain pauses are false; no campaign sender was invoked.

**Followup cutover complete:** source `e0eb48c`, deployment
`dpl_6qyMLvE2zWf5H6HVmQ1Nu8irQuDX`. Lead/consent records, both due queues
and owner notices are live on Neon. Resumed **11:15:12 UTC**; exact post-resume
verification passed. All migrated-domain pauses are false. Cart campaign bodies,
receipts, links, suppressions and vouchers remain Redis-owned.

**Coupon cutover complete:** source `d811766`, deployment
`dpl_9DQzruwLotLTmAZM9o3tH8ycyhSG`. Coupon authority is Neon; checkout,
order mutations and payment processing resumed at **20:31:40 UTC**.
All migrated-domain pauses are false; SQL payment ingestion remained open.

## Historical order/communication cutover evidence

**Orders, fulfilment/shipping and durable payment ingestion are live on Neon.**
The earlier production deployment `dpl_JDzAxWG9qjk7REYCyffrkh6d7FLJ` was ready with
`ORDER_STORE=postgres`, `PAYSTACK_EVENT_STORE=postgres`, and both pauses false.
**Order-confirmation receipts/outbox are also live on Neon**, with
`ORDER_NOTIFICATION_STORE=postgres`, `ORDER_NOTIFICATIONS_PAUSED=false`.
Email-audit snapshots/handled markers are live with `EMAIL_AUDIT_STORE=postgres`,
`EMAIL_AUDIT_PAUSED=false`.
Restock signups and confirmation jobs are also live with `RESTOCK_STORE=postgres`,
`RESTOCK_PAUSED=false`. All migrated-domain pauses are false.
Reviews/custom designs and saved conversations remain on Neon. Operator store/pause settings were
updated without changing the ordinary local test Paystack key.

- Imported and verified **339 orders, 243 shipments and 10 refunds**, with zero
  quarantines/mismatches. One earlier order stub is retained separately.
- Admin reads show the same **1 active and 235 completed successful orders**;
  exact CSV, all order/history details, search, filters, pagination and preorder
  totals match the pre-cutover baseline.
- Live discovery, event processing and reconciliation passed; no historical
  purchase effects were attempted. Two held backfilled payments were read-only
  audited: both already had accepted customer/owner confirmation receipts and
  paid allocations, with no voucher or SQL external attempt. Both were
  acknowledged with retained evidence, **not retried**. Final queue: two done
  reconciled events, one ignored synthetic probe, zero held/pending events.
- **242 accepted shipments and one existing pending manual receipt** remain
  preserved. Its original pending state/deadline was not reset.
- Existing reviews/photos/custom links and checkout passed read checks.
  **933 tests passed, 32 skipped**, clean production build/TypeScript and
  changed-file lint passed.
- Fixes were retained in local commit **`a09ead9`** on top of the preserved
  `b8be1f0` review fix, then published in the coordinated recovery history.

**Phase 6 decisions received:** the owner confirmed all **455 unnamespaced
communication keys** are live and chose **90-day saved-conversation retention**.
The transcript slice is now **live on Neon**: 12 conversations/15 turns imported,
paused/reconciled and verified with zero drift; original activity starts the
90-day deadline. Source `4cfcced` and its
clean production build pass; **960 tests passed, 32 skipped**.
The receipt/outbox cutover completed on **28 November, 06:12 UTC**, source
`307c682`: **422 accepted receipts**, all linked to orders, zero quarantines or
mismatches after a 330-second drain and unchanged-source reconciliation.
Authenticated paused/resumed dashboard/CSV/conversation DTOs match exactly;
the live notification worker returned zero sends/retries/held jobs.
All order/payment/notification pauses are false. No historical messages were sent.

The email-audit-history slice is live in source `e9439d9`, with
**1,009 tests passed, 32 skipped**, clean build/TypeScript and full lint.
Migration `0008` is applied; one audit report
and one permanent handled marker are bulk imported and exactly verified.
Actual Neon validation passed in a rolled-back transaction. A 255-second
audit-only drain and exact final reconciliation passed; authenticated Redis/SQL/
resumed audit DTOs match, and mutation-pause/privacy checks passed.
**Resumed at 06:26:54 UTC**. Financial and order-notification processing stayed
unpaused throughout this slice. Other remaining communication paths are Redis.
The restock slice completed at **06:51 UTC**, source `f3fc019`: six signups/six
accepted receipts, zero quarantines/mismatches after a 336-second restock-only
drain. Exact private DTOs and the live no-send worker passed; no historical
confirmation was replayed. Its source passed **1,040 tests, 32 skipped**, full
lint and clean build/TypeScript. Phase 6 followups/cart/campaigns remain Redis.
See [Phase 6 scope and runbook](archive/migration/neon-redis-phase-6.md).

Neon recovery remains unverified with the risk accepted for this cutover.
Controlled real-provider new-payment/fulfilment write-lifecycle acceptance,
extended monitoring and provider recovery exercises remain outstanding.

The chronological preflight/cutover notes below preserve intermediate states;
the current outcome and authority table govern any continuation.

## Resume preflight — 27 November 2026

The owner requested continuing the migration and authorised access through the
existing local Neon/Redis credentials and Vercel login. Read-only checks confirmed:

- Neon is reachable over certificate-verified TLS; the versioned migration runner
  reports **zero pending migrations**.
- The Vercel project is accessible. Production project settings still select
  `REVIEW_CUSTOM_STORE=postgres`, `REVIEW_CUSTOM_PAUSED=false`, with order/payment
  store and pause variables unset (Redis/legacy defaults). Redis credentials match
  the local connection. `CRON_SECRET` is configured; sensitive Neon/admin values
  cannot be retrieved for comparison.
- The current repository suite passes **931 tests, 32 skipped**. A credential-free
  build of committed HEAD in an isolated directory passes, including TypeScript.
  The ordinary workspace typecheck still fails on pre-existing duplicate/stale
  generated `.next/types` files; none were deleted.

The fresh encrypted read-only capture completed at **16:37 UTC**:

- **339 live transactions**, 10 refunds and zero disputes.
- **243 distinct shipments**, 243 completion dates and 133 manual review-message
  dates. Shipping ownership is unresolved for **699 Redis keys and 25 local
  receipts (724 sources)**.
- An offline hypothetical all-live assessment has zero remaining rejects and
  zero conflicting shipment aliases. Of the 243 shipment pairs, 218 have explicit
  references in the live capture and 25 have email-only matches. This assessment
  is **not** an approved ownership map or permission to invent order links.
- Neon still has six applied migrations and 142 live order stubs, with **zero
  enriched orders**. `pg_trgm` is installed.
- The new encrypted Redis baseline passed isolated native restore verification:
  **1,996 keys restored**, zero expired keys skipped, and **199 local-file
  checksums verified**. This does not establish Neon recovery or restore files.
- Production is ready on commit `b8be1f0` (`Review fix`), one commit ahead of the
  checked repository HEAD `29e95d5`. Its review fix must be preserved in any
  deployment; the clean build above tested repository HEAD, not that newer
  production commit. Full repository ESLint and `git diff --check` also passed.

Private evidence is under `.local/migration/phase5-preflight-1795797290719/`
and `.local/migration/2026-11-27T16-34-55-258Z/`; the encrypted hypothetical
assessment is explicitly marked unapproved. Source matching and the instruction
to continue are not treated as proof that ambiguous records are live.

**Owner decision received:** all shipping records, including the 25 manual
shipments, are live. The owner explicitly approved continuing this order/payment
migration without verified Neon recovery and accepted holding ambiguous external
attempts for manual review. The private approved ownership map covers all 724
sources; the reviewed plan has **339 orders, 243 shipments and zero quarantines**.
Its digest is
`4243912f970fff0eef2771b300a3579997fc8de64bf88e40a6155374fe1b6d85`.

The side-effect-free bulk import was started. Runtime authority is still
Redis/legacy until the paused final reconciliation and cutover pass. A normal
admin login now succeeds after the owner updated the private local credential;
the pre-cutover dashboard baseline reports **1 active and 235 completed successful
orders**, zero outstanding preorder orders, and 26 published reviews. The
baseline CSV and private dashboard snapshots are retained encrypted.

The exact deployed `b8be1f0` source also passes a clean production build. Its
suite has **931 passed, 32 skipped and one stale review-preview assertion**:
the deployed review-average change truncates to 4.6 while that older assertion
still expects 4.7. This is distinct from the all-green repository-HEAD suite;
the deployed review change will not be reverted as part of migration.

**Cutover in progress:** a same-source redeploy preserving `b8be1f0` is ready as
`dpl_GVuL2kGiAEG3mH92QUYk6ngZuETs` at **16:51 UTC**, with
`ORDER_STORE=redis`, `ORDER_PAUSED=true`, `PAYSTACK_EVENT_STORE=postgres`,
`PAYSTACK_EVENT_PAUSED=true`. Durable ingestion must remain available while
workers/fulfilment are paused. Do not switch back to legacy after acknowledging
SQL events; retain the pause and reconcile/roll forward if a later gate fails.

The bulk copy completed: **582 groups inserted (339 orders and 243 shipments)**.
All 10 captured refunds were separately imported and verified without provider
actions. Two paused captures show zero order/shipping/local-receipt changes, and
their full domain plans match the bulk plan exactly after excluding only the
capture-level metadata and order observation timestamps. No records/checkpoints
were cleared or rewritten to manufacture agreement. Original observation times
remain valid for the identical imported values; the newer encrypted source
captures provide final comparison evidence. Full destination verification and a
post-drain live source check are running before authority is switched.

The signed synthetic unsupported-event probe was durably acknowledged twice
but persisted once, with zero worker attempts while paused. This confirms the
deployed and operator Neon connections reach the same database. A validly signed
unsupported probe against the superseded deployment returned 401. Public-review,
photo and custom-link read checks passed: all 26 published reviews match SQL and
the custom link does not expose its token. There is no longer an unpublished
review/photo fixture in production, so a new pending-photo privacy check is **not
claimed**; a nonexistent-photo request returned 404.

The thank-you campaign CLI's remaining direct Redis completion reads were found
during the operator audit. It now reads/rechecks completion through the
authenticated production order API instead; campaign receipts remain Redis
pending Phase 6. The CLI was not run and no campaign messages were sent.

Destination verification passed against a coherent read-only Neon snapshot at
**17:02 UTC**, copied only into disposable RAM and checked using the existing
`verifyOrderPlan` implementation: **339 orders, 243 shipments, zero mismatches**.
Currency/status totals in minor units: ZAR success **22,024,700**, failed
**7,442,600**, reversed **630,000**. The ordinary remote verifier independently
passed with the same totals and zero mismatches.
The final live Redis source check started **516 seconds after the paused
deployment** and matched all **701 domain keys plus 25 local receipts**, with no
instability. Selecting SQL reads/writes while keeping workers paused is now in
progress; do not resume before authenticated live acceptance passes.

The first paused-SQL dashboard comparison caught one missing pending manual
receipt in history: the record was present in SQL but the history adapter
incorrectly filtered to accepted receipts. The domain remained paused. Removing
that filter and adding a regression test restores legacy dashboard behavior
without exposing frozen messages or making the old pending send retryable.
The operator campaign completion-read fix and stale review-preview assertion
were included in the isolated candidate. **933 tests pass, 32 skipped**, ESLint
passes and a credential-free production build including TypeScript passes.

Paused fix deployment: `dpl_9X6J23w3deETa2imXr8m1f7f2Rpr`, ready **17:09 UTC**.
It preserves base commit `b8be1f0` plus four explicitly selected, tested source/
test files; no source commit/push was created for this patch. Its retained patch
SHA-256 is `b97ed3d497bdbf29fdff1234c6acf883b4e118589af3d136d05b38d057b50c1d`.
The local branch was fast-forwarded to the already-deployed review fix without
discarding working changes.

Authenticated paused-SQL acceptance passed at **17:10 UTC**: all order details
and histories match the paused Redis baseline, CSV bytes match exactly,
search/missing-search, pagination, preorder totals and public review API match,
and fulfilment mutations plus payment workers remain paused. The SQL resume
redeploy is now in progress.

## Current authority

| Domain | Recorded authority | Evidence |
| --- | --- | --- |
| Reviews/custom designs | Neon; `REVIEW_CUSTOM_STORE=postgres` | [21 November cutover](archive/migration/neon-redis-cutover.md) |
| Orders/completion/shipping | Neon; `ORDER_STORE=postgres`; Paystack remains payment authority | [27 November cutover](archive/migration/neon-redis-phase-5.md#production-cutover--27-november-2026) |
| Payment event processing | Neon durable inbox/guards; `PAYSTACK_EVENT_STORE=postgres` | Same status |
| Saved hat conversations | Neon; `CONVERSATION_STORE=postgres`; 90-day activity-based retention | [Phase 6 conversation cutover](archive/migration/neon-redis-phase-6.md#actual-conversation-cutover) |
| Order-confirmation receipts/jobs | Neon; `ORDER_NOTIFICATION_STORE=postgres`; permanent per-recipient identities | [Phase 6 receipt cutover](archive/migration/neon-redis-phase-6.md#order-confirmation-receiptoutbox-candidate) |
| Email audit snapshots/handled markers | Neon; `EMAIL_AUDIT_STORE=postgres`; first handled timestamp retained | [Phase 6 audit cutover](archive/migration/neon-redis-phase-6.md#email-audit-history-cutover) |
| Restock signups/confirmation jobs | Neon; `RESTOCK_STORE=postgres`; existing retention/consent preserved | [Phase 6 restock cutover](archive/migration/neon-redis-phase-6.md#restock-cutover) |
| Coupons/reservations/customer-use counts | Neon; `COUPON_STORE=postgres`, `COUPONS_PAUSED=false` | [Phase 7 coupon cutover](archive/migration/neon-redis-phase-7.md#coupon-slice) |
| Checkout leads/consent, owner notices and owner/customer due queues | Neon; `FOLLOWUP_STORE=postgres`, `FOLLOWUPS_PAUSED=false` | [Phase 6 followup cutover](archive/migration/neon-redis-phase-6.md#checkout-followup-candidate--29-november) |
| Thank-you campaign recipient receipts and daily quota counters | Neon; `CUSTOMER_CAMPAIGN_STORE=postgres`, `CUSTOMER_CAMPAIGNS_PAUSED=false` | [Phase 6 campaign-history cutover](archive/migration/neon-redis-phase-6.md#thank-you-campaign-history-candidate--29-november) |
| Review outreach receipts and original refund-campaign history | Neon; `REVIEW_OUTREACH_STORE=postgres`, `REVIEW_OUTREACH_PAUSED=false`; request enablement unchanged | [Phase 6 outreach cutover](archive/migration/neon-redis-phase-6.md#review-outreachhistory-candidate--29-november) |
| Cart campaigns, recovery/unsubscribe links, suppressions, receipts and vouchers | Neon; `CART_EMAIL_STORE=postgres`, `VOUCHER_STORE=postgres`; both pauses false | [Phase 7 cart/voucher cutover](archive/migration/neon-redis-phase-7.md#cartvoucher-slice--live-on-neon-29-november) |
| Research | Neon schema and application code deployed; no new submission test in this cutover | Same status |
| Inventory/preorders/allocations | Neon; `INVENTORY_STORE=postgres`, `INVENTORY_PAUSED=false`; shared stock/coupon/voucher transactions | [30 November inventory evidence](archive/migration/neon-redis-phase-7.md#inventory-cutover-evidence--30-november-2026) |
| Operational locks/sessions/rate limits | Redis, retained | Existing runtime paths |
| Review/custom files | Blob / R2 respectively | Existing runtime paths |

Seventeen SQL migrations are applied, including cart/voucher migrations `0014`–`0015`
and inventory migration `0016`.
Coupon migration `0010`, import and production
cutover are complete. Orders have now actually been
imported, verified and cut over, not merely provisioned. Neon recovery remains
unverified under the explicitly accepted limitation.

The coupon candidate passes **1,059 tests, 32 skipped** and full lint. Its fresh
offline plan reconciles three scoped coupons and one released reservation with
zero quarantines; it does not replay holds/redemptions. Source `d811766` also
passes a clean build/TypeScript and actual Neon concurrency validation (eight
competing reservations, one accepted; all owned synthetic test data cleaned up).
Final capture followed a **405-second** drain (verified predecessor maximum:
300 seconds); both namespaces, three coupons and one released reservation matched
exactly, with zero holds/redemptions or mismatches. Paused SQL and resumed private
DTO/authentication/privacy acceptance passed. No financial actions were replayed.
See [Phase 7 implementation and remaining gates](archive/migration/neon-redis-phase-7.md).

## Outstanding production work

**Followup ownership approved, 29 November:** the owner explicitly approved the
one new checkout lead identified by the 28 November evening refresh as live.
Original evidence is retained, with a separately encrypted extended ownership
map; this is not blanket approval of future keys. The fresh read-only capture
contains 18 leads, two queue entries and three accepted owner notices, all
approved live; the offline plan has zero quarantines. Followup source `e0eb48c`
passes 1,091 tests (32 skipped), lint, clean build and actual Neon concurrency
validation. Bulk import, exact final reconciliation, paused SQL and live acceptance
passed; resumed at 11:15 UTC with all other authorities unchanged. Cart/voucher records remain
Redis; their offline audit also found an expired pending send window, which must
not be restarted or replayed.

1. Complete a controlled real-provider write-lifecycle acceptance with the owner;
   read checks and synthetic tests do not prove a live purchase/fulfilment lifecycle.
2. Continue monitoring and complete provider recovery/post-write rollback
   exercises. The encrypted SQL application's disposable restore has passed,
   but Neon provider recovery remains unverified under the accepted risk.
3. Preserve the existing held payment case for explicit reconciliation, not retry.
4. Retire migrated Redis keys/adapters only after reconciliation, retention and
   explicit approval. No retirement or provider-file cleanup is currently approved.
   Redis operational state, Blob and R2 remain necessary.

These steps cannot be replaced by deleting legacy files or flipping defaults.
The live order dashboard now uses indexed SQL pagination. Legacy business keys
remain retained; no key/file cleanup or provider-credential removal was performed.

## References

- [Detailed order cutover and backfill procedure](archive/migration/neon-redis-phase-5.md)
- [Review/design rollback rules](archive/migration/neon-redis-cutover.md)
- [Recovery history](archive/migration/neon-redis-recovery-test.md)
- [Original multi-phase plan](archive/migration/neon-redis-migration.md)

Archived documents preserve historical observations, not current deployment instructions. Start with this page and update it when a production milestone actually completes.
