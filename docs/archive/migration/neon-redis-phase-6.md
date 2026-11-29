# Phase 6 — communication history and durable jobs

Status — **28 November 2026:** saved conversations, the order-confirmation
receipt/outbox, email audit snapshots/handled markers and restock signups/
confirmation jobs, checkout leads/consent, owner notices and both followup due
queues, thank-you campaign recipient receipts and daily attempt counters are
**live on Neon** after the paused cutovers below. Review outreach receipts and
original refund-campaign history completed their SQL cutover at **16:12 UTC**.
Remaining communication adapters are not yet switched. Orders/payment ingestion are already
live on Neon under the completed [Phase 5 cutover](neon-redis-phase-5.md).
Other communication receipts, opt-outs and campaign state still use Redis.
Start with [current migration status](../../migration-status.md).

## Owner decisions received

The owner explicitly confirmed **all 455 unnamespaced communication keys are
live** and selected **90 days** of saved-conversation retention, measured from the
last recorded activity rather than import time. The private decision record and
offline aggregate audit are in `.local/migration/phase6-resume-2026-11-27/`.

On **29 November**, the owner additionally approved the one newly discovered
unnamespaced checkout lead identified by the 28 November evening refresh.
The extended encrypted map retains the original approvals and adds only that
specific source key. A fresh read-only capture found no further unapproved keys:
18 leads, two due entries and three accepted owner notices; offline planning has
zero quarantines. This approval does not classify future unknown keys.

The 27 November capture contains **455 unnamespaced communication keys**:

| Source | Keys | Decision needed |
| --- | ---: | --- |
| `smelt:order-confirmation:v1:*` | 233 | Owner approved live |
| `smelt:owner-order:v1:*` | 189 | Owner approved live |
| `smelt:followup:v1:*` | 33 | Owner approved live |

This is a separate decision from the earlier shipping approval. A refreshed
capture still needs review for newly discovered or changed records; matching
emails/provider identifiers alone does not authorise relabelling unknown data.

Saved hat conversations occupy **25 deployment-scoped Redis keys**, representing
**12 complete conversations and 15 answered turns** in this capture. None are
expired under the approved policy. Preserve deployment independently of payment mode;
`production` is not proof of `live` payment ownership. Never restart historical
retention/expiry clocks on import.

## Saved-conversation slice

The opt-in SQL paths use `CONVERSATION_STORE=postgres` and the process-scoped
`CONVERSATIONS_PAUSED` flag; the defaults retain Redis behavior. Preview/
development deployments reject production SQL access, and SQL failure never
falls back to Redis. Sessions, question rate limits and AI-provider behavior stay
unchanged.

- Migration `0006_hat_conversation_retention` adds only transcript metadata and
  turns, with deployment ownership, foreign keys, unique turn sequences, payload
  checks, expiry indexes and an enforced 90-day activity-based deadline.
- SQL begin/finish operations serialize per conversation, retain the original
  first question/start date and concurrent turns, and never overwrite a terminal
  answer or resurrect expired history.
- List/get enforce expiry even before the authenticated daily
  `/api/cron/conversation-cleanup` job removes expired transcripts/turns.
  Reusing an expired browser conversation ID starts fresh, not from old content.
- `migration:capture-conversations -- --read-only` captures only transcript keys
  with incremental scans and bounded reads into the existing encrypted archive
  format. `migration:conversations -- <private-capture-directory>` defaults to
  an offline plan. Apply/verify require the reviewed digest; changed imports need
  `CONVERSATIONS_PAUSED=true` and `--reconcile-from=<private-plan-directory>`.
- Imports do not call AI, email, payment or file providers. Unknown metadata,
  orphan indices, incomplete sequences, unstable records and unexpected expiry
  are quarantined. Reconciliation requires exact old rows/checkpoints and cannot
  overwrite newer application writes, recreate cleanup-deleted records or
  rewrite terminal turns.

The local synthetic suite passes **960 tests, 32 skipped**, including the new
retention/import/concurrency/preview and cleanup-authentication cases. Full lint
passes. The actual archived 12-conversation/15-turn plan has zero quarantines.

### Actual conversation cutover

- Migration `0006` applied; **seven schema migrations** are now applied. The
  migration adds only the two new transcript tables/constraints/indexes.
- Actual Neon synthetic begin/finish/duplicate rejection/expiry cleanup passed
  inside a rolled-back transaction; **zero synthetic rows remain**.
- Fresh encrypted bulk capture: `.local/migration/conversation-capture-1795801003133/`.
  Imported and verified **12 conversations, 15 turns, zero quarantines/mismatches**.
- Committed source `4cfcced4b44b906126f381dbb66b1ce8de59ad7d` passed a clean,
  credential-free production build/TypeScript. No commit was pushed.
- Paused Redis deployment `dpl_7ayU3vPqFDA7u4BB5qJMi6GuvnTY` ready at
  **17:41:59 UTC**. Transcript writes/cleanup paused; orders/payment workers stayed
  on SQL, unpaused. The superseded deployment's AI path redirects to Vercel SSO
  before application execution; no AI call was made by that probe.
- Two paused captures matched the bulk records exactly. The final capture,
  `.local/migration/conversation-capture-1795801395702/`, started **76 seconds
  after the paused deployment**, beyond the AI route's 60-second request limit.
  Final reconciliation: **12 checkpointed, zero inserted/changed/deleted**.
  Final plan:
  `650a1b8de31e3bb4231d466d289a4fa48dee027d70a267f81f43054e6c98efac`.
- SQL selection while paused: `dpl_EgHMjgMxxrtVkpMKtPcJctkrdDFB`.
  Authenticated list/all-transcript DTOs matched the Redis baseline exactly;
  unauthenticated access returned 401, nonexistent transcript 404, private
  no-store headers passed and cleanup was paused.
- **Resumed at 17:57:50 UTC**, deployment
  `dpl_BNC7ouGwjDP45sK2HokAPRzR8Min`. Production/operator settings are now
  `CONVERSATION_STORE=postgres`, `CONVERSATIONS_PAUSED=false`.
  Post-resume live checks at **17:58 UTC** again matched all 12 transcripts/15
  turns exactly; authenticated cleanup returned zero expired records, and
  checkout returned 200. Orders/payment flags remained unchanged and unpaused.
- Imports/probes did not call AI or send email, alter payments or provider files.
  Existing transcript keys are retained inactive pending later retirement;
  ordinary SQL access/cleanup enforces the approved 90-day policy. Backup/source
  retirement is separate from active-store retention, not automatic key deletion.

Private acceptance/capture/decision evidence is in
`.local/migration/phase6-resume-2026-11-27/` and the encrypted capture directories.
After SQL resumes, never flip back to Redis or promote the old deployment:
pause transcript mutations, reconcile/roll forward, verify, then resume.

## Other discovered source families

### Checkout followup candidate — 29 November

The local candidate adds `FOLLOWUP_STORE`/`FOLLOWUPS_PAUSED` and migration
`0011_checkout_followups` (now applied). Lead DTOs, physical source expiries,
consent, owner closure/version guards, original notice payloads and both due
queues are preserved. The rate limits and operational cart-worker lock stay Redis.

- Lead and owner/customer scheduling changes commit together in SQL. Expired
  bodies are hidden on read and cleaned without restarting retention.
- Owner notices retain `checkout-followup/<original-version>` identities and a
  frozen message/original 23-hour deadline. Imported undelivered notices are held
  for manual review; network ambiguity, expired leases or accepted-but-not-
  persisted outcomes cannot automatically replay.
- Cart campaigns, voucher creation, receipts, recovery/unsubscribe links and
  suppressions remain Redis-owned. Their worker uses the selected followup lead/
  queue adapter, never stale Redis leads after SQL selection. A durable campaign/
  receipt update precedes a SQL queue change: failure leaves retryable scheduling,
  but the saved terminal state/next due/accepted receipt prevents duplicate sends
  or voucher creation. This boundary is tested, not a claim of cross-store atomicity.
- Followup pause fences capture, owner/cart workers and cart unsubscribe mutations;
  checkout/payment/order/other migrated-domain authorities stay unchanged.
- The actual approved capture rehearsed import/reimport/exact verification with
  18 leads, two customer due entries, three accepted notices and zero owner due
  entries. No provider calls or messages were made.
- Committed source `e0eb48c` passes **1,091 tests, 32 skipped**, full lint and a
  clean credential-free production build/TypeScript. Actual Neon validation used
  eight independent competing transactions: exactly one notice claim succeeded;
  duplicate acceptance and closure guards passed. All exact owned synthetic
  **test-namespace** records were cleaned, with zero remaining and no providers.
- Migration `0011` is applied (twelve migrations total). Bulk import and exact
  verification passed: 18 leads, two customer due entries, three accepted notices,
  zero mismatches. No new sends were enqueued.
- Followup-only paused deployment `dpl_8rFBYPmRaSUrUP7txgVxn8yNqqGs` ready at
  **29 November 10:54:44 UTC**. Functional capture/cart-worker/owner-worker/
  unsubscribe pause, private/no-store, authentication and old-deployment fencing
  acceptance passed. A private check initially assumed an omitted sensitive
  feature flag was disabled; HTTP checks proved the actual enabled pause instead.
  A subsequent transient authentication check passed on normal revalidation.
- Final capture at **11:12 UTC** followed a **1,060.628-second** drain, exceeding
  the predecessor's verified 300-second maximum invocation duration. Source
  remained exactly unchanged; reconciliation checkpointed the namespace without
  inserting or modifying records. Final plan:
  `2b45b59364b045eca815b43b34a186f5d3c7357b6a683401f9a814a1ac076bb6`.
  Checkout, order and payment processing remained available throughout.
- Paused SQL deployment `dpl_Dj2DNysvt2fA6A3r1Ed73DEZmdtM` passed exact
  destination/authentication/privacy/pause checks at **11:14 UTC**.
  **Resumed 11:15:12 UTC**, deployment `dpl_6qyMLvE2zWf5H6HVmQ1Nu8irQuDX`.
  Live acceptance at **11:15 UTC** again verified all 18 leads, two customer due
  entries and three accepted notices exactly, with zero mismatches. All prior
  SQL authorities remained unpaused; local followup flags now match production.
  No historical notices, campaign messages or financial actions were replayed.
  Redis source keys are retained inactive; never reimport stale data or flip back
  after SQL writes. Cart campaigns/vouchers/receipts/links/suppressions are still
  Redis-owned, with selected SQL lead/queue access.

### Thank-you campaign-history candidate — 29 November

The next independently scoped candidate adds `CUSTOMER_CAMPAIGN_STORE` and
`CUSTOMER_CAMPAIGNS_PAUSED`, plus additive migration
`0012_customer_campaign_history` (now applied). The explicit-live thank-you CLI reads receipts/
daily attempt counters from its selected adapter; its Redis lock stays operational
and cart suppressions remain on their still-authoritative Redis path.

- A permanent environment/campaign/recipient identity protects pending, rejected
  and accepted recipients alike from automatic replay. Original provider IDs,
  idempotency identifiers, references and timestamps are retained exactly.
- SQL recipient claim and quota increment commit together, serialized per
  campaign, with a 75-attempt daily cap and a database-clock day recheck.
  A pending message is frozen before the provider call; an unresolved pending
  record cannot become eligible again even after provider idempotency expires.
- The offline actual capture reconciles **75 accepted recipients and one
  permanent 75-attempt counter**, zero quarantines. Disposable PostgreSQL
  import/reimport/exact DTO verification passed. No campaign CLI/provider run
  was performed.
- Committed source `85fb47e` passes isolated credential-free production build/
  TypeScript, full lint and **1,104 tests, 32 skipped** with two test workers.
  An earlier four-worker run suffered worker-start/time-limit failures; the clean
  bounded-worker run passed without changing production behavior.
- Migration `0012` applied (thirteen total). Actual Neon validation used eight
  independent claims for one remaining daily quota slot: exactly one succeeded,
  duplicate/pending/accepted guards held, and every exact owned synthetic
  test-namespace receipt/counter was cleaned with zero remaining. Bulk import/
  exact verification passed for all 75 historical accepted receipts and the counter.
- Paused deployment `dpl_GtKmEmrTxQ94tJdinjuy3hQwcAng` ready **11:50:26 UTC**;
  normal-admin/private-read and actual selected-adapter DTO/pause acceptance
  passed at **11:50 UTC**. No active local campaign sender or source campaign lock
  was present. The new local operator adapter is paused too.
  Checkout, orders, payments, followups and all prior SQL authorities remain
  available/unpaused. Final reconciliation requires a 330-second drain against
  the actual predecessor's verified 300-second maximum invocation duration.
- Final capture at **11:56 UTC** followed a **363.176-second** drain and found
  exactly unchanged receipts/counter, no active source lock, zero mismatches.
  The namespace checkpointed with zero inserts/changes; final plan:
  `5d450368f3bb8a649b81c9b6a28ff5542b8e3002626805c0d8f804672b1527ea`.
- Paused SQL deployment `dpl_2ZEm8h5CFgvptkzVxN1eD1GgMFVG` passed exact
  selected-adapter DTO/counter, operator-pause and authentication/privacy checks.
  **Resumed 12:00:16 UTC**, deployment `dpl_AWvGUpoa4ZPFBP4VknwRPmLT7MG5`.
  Live checks again matched all 75 accepted recipients and the 75-attempt counter.
  No campaign CLI/provider sender was invoked, no message was replayed and all
  prior SQL authorities remained unpaused. Local operator flags match production.
  Source Redis keys remain inactive, not retired.

### Review outreach/history candidate — 29 November

The local candidate adds `REVIEW_OUTREACH_STORE`/`REVIEW_OUTREACH_PAUSED` and
additive migration `0013_review_outreach_history` (now applied).

- The fresh read-only source has **55 accepted outreach receipts, 55 accepted
  refund-campaign receipts and 55 delivered observations**. Every triplet matches
  the exact provider ID, campaign and acceptance timestamp. Offline planning has
  zero quarantines. Original `review-refund/2026-10-08/<reference-hash>`
  idempotency identifiers are retained, not replaced with scheduler identifiers.
- New automatic invitations and frozen outreach preparation share one SQL
  transaction. An existing human invitation is not revoked, and failed outbox
  preparation rolls the new invitation back. Concurrent creators cannot rotate
  the token behind the winning frozen message.
- Single-send claims use leases; explicit rate/quota rejection may retry only
  within the first 23-hour window. Imported pending receipts, expired leases,
  network ambiguity and accepted-but-not-persisted outcomes remain held.
- The completed private one-off campaign script was preserved with a checksum,
  then fenced from provider/business actions after SQL order/review selection:
  its old eligibility/invitation reads use inactive Redis records. Closing an old
  operator session/lock remains permitted. No historical sender was run.
  `reviews:campaign-history` provides selected SQL, read-only aggregate history
  without fetching providers or exposing tokens/recipients/provider IDs.
- Vouchers and their remaining reward queue stay Redis-owned for the separate
  financial slice; review reward receipts follow selected SQL after cutover.
  Existing SQL order/review and all other migrated authorities stay unchanged.
  Runtime selection remains separately gated below.
- Full local suite passes **1,131 tests, 32 skipped** with two thread workers;
  full lint passes. A separate fork-worker run stalled during worker startup;
  no passing result was inferred from that incomplete run. Source TypeScript has
  no errors apart from the already-known duplicate/stale workspace `.next/types`;
  a clean committed build remains required.
- The existing review-request feature flag is **not exactly the enabled value**.
  Its exact bytes/hash are retained in private evidence and must not be corrected
  or enabled during this migration. Migrating history must not activate a backlog.
- Source `19be033` passes an isolated credential-free production build/TypeScript,
  full lint and all 1,131 tests (32 skipped). Migration `0013` applied (fourteen
  migrations total). Bulk import/exact verification passed for 55 receipts and
  110 campaign-history rows with zero mismatches.
- Actual Neon concurrency validation ran eight independent invitation/outbox
  creators and eight independent send claimers: one winner in each case. The
  winning frozen token remained valid, duplicate settlement was rejected and all
  exact owned synthetic test order/invitation/job rows were cleaned, zero remaining.
- Paused deployment `dpl_7euDX79HzxLtYe8B3o3eVEerQ33r` ready **12:40:09 UTC**.
  Exact Redis DTO/authentication/privacy, sender-pause and old-deployment fencing
  checks passed at **12:41 UTC**. The authenticated request worker stays disabled
  under its preserved feature flag; the reward worker is demonstrably paused.
  Final reconciliation requires a 330-second drain beyond the verified
  predecessor maximum of 300 seconds. All other SQL authorities stay unpaused.
- Final source capture followed a **379.134-second** drain: all 55 receipts and
  110 history rows matched exactly, zero active locks/mismatches. Reconciliation
  checkpointed the namespace with no inserts/changes; final plan:
  `bc08c45cd16c3f06a4697ec13df99355175c283e5e9014a2b1d68773d2dea030`.
- SQL-selected paused deployment `dpl_E5PT8m2N1UbTUpHp6JngDJq4YFQ2` passed
  exact DTO/authentication/privacy and pause acceptance at **16:09 UTC**.
  **Resumed 16:10:38 UTC**, deployment `dpl_BAwXx1vX5scc7YaX8JoAszVDciSV`.
  Live acceptance at **16:12 UTC** again matched all 165 records exactly and
  confirmed requests remain disabled under the identical feature-flag bytes.
  No messages, invitations, provider calls or historical actions were replayed.
  All prior SQL authorities remain unpaused; local outreach flags match.

### Order-confirmation receipt/outbox candidate

This independently staged slice is now **live on SQL**, with
`ORDER_NOTIFICATION_STORE=postgres`, `ORDER_NOTIFICATIONS_PAUSED=false`.
The default remains Redis for unconfigured environments; switching requires
SQL orders/payments. `ORDER_NOTIFICATIONS_PAUSED` fences senders and the new
authenticated `/api/cron/order-notifications` worker. Financial guards, stock
allocations and voucher ledgers are unchanged.

- Additive migration `0007_order_notification_outbox` adds permanent per-recipient
  receipt identities and an order workflow timestamp. Both recipient jobs and
  that timestamp commit in one transaction; first messages/deadlines are frozen.
- The worker uses the exact existing Resend payloads and idempotency identifiers.
  Only explicit rate/quota rejection retries within the original 23-hour window.
  Network ambiguity, missing IDs, expired sending leases and accepted-but-not-
  persisted outcomes cannot trigger automatic replay.
- Admin job inspection excludes frozen messages, source payloads and leases;
  email auditing reads the selected store, never stale Redis after SQL selection.
- Fresh read-only capture at **18:19 UTC** found **422 accepted receipts**, all
  covered by the approved live ownership map and linked by exact reference hash
  to SQL orders. Zero pending receipts or quarantines. No provider calls made.
- The offline plan digest is
  `12c5bdfb7b62450ac6aeff16533ccd45d2eec850690c3301210098c2ecfd32b3`.
  Disposable PostgreSQL rehearsal imported all 422, checkpointed all 422 on rerun,
  verified exactly and ran the worker with **zero sends**.
- The full local suite passes **995 tests, 32 skipped**. The ordinary workspace
  typecheck still encounters pre-existing duplicate `.next/types` artifacts;
  a clean credential-free production build/TypeScript passed for committed source
  `307c682a0ac5bbb06bd4aa964d4b916db1058c81`.
- Migration `0007` applied; eight schema migrations are now applied. Actual Neon
  synthetic enqueue/claim/accept/hold validation passed in a rolled-back
  transaction, with no remaining synthetic rows or provider calls.
- Bulk imported and exactly verified all **422 accepted receipts**, zero
  mismatches. Redis remains authoritative until the final paused gates pass.
- Paused deployment `dpl_ANLLis49dPQCK24obn5qSgvuwJYv` ready **18:38:36 UTC**;
  notification senders, order mutations and payment processing are paused, while
  SQL payment ingestion stays open. Existing SQL authority and conversation
  availability are unchanged. Authenticated dashboard, exact CSV, review and
  conversation DTOs match the baseline; paused worker probes pass.
- A signed unsupported synthetic event was acknowledged twice and stored once
  with zero processing attempts while paused; invalid signatures and the
  superseded deployment returned 401. No real payment actions were invoked.
- Final capture at **18:44 UTC**, 330 seconds after pause, matched all 422 accepted
  receipts exactly. Final reconciliation checkpointed all 422 with zero inserts,
  changes or mismatches. Plan:
  `1d3606af80b0c8366d89088d01b97f00036bd0727819846c1f6873ccf84215a1`.
- SQL-selected deployment `dpl_3BYiaUCAP38xRpanfsF5kxeStXfc` was ready, but the
  operator's immediate post-deployment check failed and its next dashboard check
  did not pass. Processing remained paused; no acceptance was inferred.
  On 28 November, Vercel access was refreshed through the existing cached CLI,
  source/tree/flags were reverified and full paused acceptance passed.
  No real payment was pending; the sole pending event was the unsupported probe.
- **Resumed 28 November at 06:12:56 UTC**, deployment
  `dpl_9DYGh3Djisp8bZtmEAqrHWSFeuMa`, source `307c682`. At **06:13 UTC** the
  authenticated dashboard/all-page receipt lists, exact CSV, reviews and
  conversation summaries matched baseline; the worker reported 422 accepted,
  zero sends/retries/held/persistence failures. All financial/notification pauses
  are false, SQL authority unchanged. Local notification settings now match.

Cutover must pause notifications, order mutations and payment processing together
while retaining SQL ingestion; drain old invocations, refresh/reconcile sources,
verify, select SQL while paused, then resume only after private acceptance.
Initial imports may not run once SQL is authoritative; subsequent changes
require a paused exact-baseline reconciliation. Historical receipts are never
enqueued, and no new retry windows are granted.

### Email-audit-history cutover

The latest email-audit snapshot and permanent handled markers have an independent
opt-in SQL adapter (`EMAIL_AUDIT_STORE`, `EMAIL_AUDIT_PAUSED`), importer and
synthetic tests. Migration `0008_email_audit_history` adds two tables and is applied.
The read-only 18:38 UTC capture plans **one report and one handled marker**, with
zero quarantines; planning does not call Paystack or send email. Latest full suite:
**1,009 passed, 32 skipped**, full lint and a clean credential-free build/TypeScript
passed for source `e9439d9`. A fresh **28 November 06:12 UTC** capture again plans
one report/one handled marker, zero quarantines. Both were imported and exactly
verified; actual Neon save/monotonic-update/first-handled-time validation passed
with all synthetic writes rolled back.
This work is **not** part of pinned
notification deployment `307c682` and does not change production authority.
The purchase ledger read remains Redis until Phase 7; receipt reads already follow
the independently selected order-notification store.

- Audit-only paused deployment `dpl_3MvmCfqx6yWXqwF1QwvaM3aMHFUG` ready at
  **06:17:07 UTC**. All financial/notification/conversation authorities remained
  SQL and unpaused; only audit writes were fenced.
- Fresh capture at **06:21:23 UTC**, 255 seconds after pause, matched the report/
  handled marker exactly. Final reconciliation checkpointed the namespace with
  zero inserts/changes/mismatches. Plan:
  `2f84cdb3f77a6341de7134ae74e4d53fa90039269c690b850ce0924cc752ab34`.
- SQL-selected paused deployment `dpl_8HVpZbQcGkfa7YKmjqgLXzCSRwXa` passed
  normal admin login, exact audit DTO, private no-store/401 and mutation-pause
  acceptance. No provider calls were made.
- **Resumed at 06:26:54 UTC**, deployment
  `dpl_A7VUUYpJdwPQVUaqSAz3nCd58K4Q`, source `e9439d9`. Live acceptance at
  **06:27 UTC** matched the same DTO and confirmed order/receipt/conversation/
  checkout availability. Local audit flags now match production.
- Redis audit keys are retained inactive. Never import their stale report after
  SQL writes, flip back to Redis or promote an old deployment. Reconcile/roll
  forward under an audit-only pause if repair is needed.

### Restock cutover

This slice uses `RESTOCK_STORE=postgres`, `RESTOCK_PAUSED=false` for email
and WhatsApp restock lists. Default Redis behavior is retained when unconfigured.
Additive migration `0009_restock_requests_and_confirmations` is applied.

- Signup and its frozen confirmation job commit together; exact original Resend
  keys and SDK `replyTo` conversion are retained. Explicit rate rejection can retry
  within the first 23-hour window. Unknown outcomes, dead leases and accepted-
  but-not-persisted results never replay automatically.
- Removal cancels pending work, scrubs its frozen contact/message data and retains
  permanent receipt identities. New consent/signup after removal has a new action
  identity from its original creation timestamp.
- WhatsApp lists retain their aggregate 90-day expiry from the most recent new
  signup; duplicate signups do not reset it. Reads enforce expiry before cleanup;
  the authenticated confirmation cron also removes expired WhatsApp lists.
  Existing email lists have no invented retention limit.
- Rate limits remain Redis. Preview/development deployments reject SQL production
  access. No fallback to stale business keys occurs after SQL errors.
- Fresh read-only **28 November 06:31 UTC** capture has **six live email signups,
  six accepted confirmations, no pending/held confirmations**, plus two scoped
  operational rate counters. There are no captured WhatsApp signup lists.
  Legacy omitted `notifiedAt` fields remain omitted, not converted to a made-up
  historical notification date.
- Offline plan:
  `cffe3c9286effed2216a051a860976a877db7d4ff84eaf7aa7d1148936dcf708`.
  Zero quarantines. Source removals/recreations and changed terminal identities
  require separately reviewed reconciliation rather than silent deletion/revival.
- Disposable PostgreSQL rehearsal imported/checkpointed the list and all six
  signups/accepted receipts, exactly verified them and ran the worker with zero
  provider calls or sends.
- Source `f3fc019` passed **1,040 tests, 32 skipped**, full lint and a clean,
  credential-free production build/TypeScript. Actual Neon transactional enqueue/
  acceptance/removal/tombstone checks passed in a rolled-back transaction.
- Bulk imported and exactly verified one list/six signups/six accepted receipts,
  with no source writes, provider actions, quarantines or mismatches.
- Restock-only paused deployment `dpl_HULq9rF4WjdzN6vRmVyCEj5Mfgjb` ready at
  **06:42:03 UTC**. Other domains stayed unpaused. Authenticated DTOs matched;
  public/admin mutations and the worker were paused, and the superseded
  deployment was fenced.
- Final capture at **06:47:39 UTC**, 336 seconds after pause, matched all business
  records. Final plan:
  `1d49f7f111c44ad56ebf08458e103716475cba1e8b2e721e348f988eb337b587`.
  Reconciliation checkpointed the list with zero changes/mismatches.
- SQL-selected paused deployment `dpl_CaWJfx6My7bmCSYQWVH15gE7Zoey` passed
  exact DTO/privacy/mutation-pause/worker acceptance.
- **Resumed at 06:51:07 UTC**, deployment
  `dpl_9cfCYPTf9M1LLSn2QAWn3T8SMaey`. Live acceptance matched all six signup
  DTOs, reported six accepted receipts and **zero sends/retries/held jobs/
  persistence failures**, and confirmed other domains/checkout availability.
  Local flags now match. Redis business keys remain inactive; operational rate
  counters remain Redis. No keys/provider files were retired.

| Family | Keys in capture |
| --- | ---: |
| Cart email, recovery/unsubscribe links and suppressions | 185 |
| Review outreach | 55 |
| Historical review-refund campaign | 110 |
| Thank-you campaign | 2 |
| Email audit | 2 |
| Email restock | 3 |

These are Redis key counts, not message/customer counts. Explicitly named
environment namespaces must remain separated. Refresh the inventory before the
actual import; TTLs and new production activity can change it.

The encrypted baseline also preserves **199 local artifacts**. Review local-only
campaign/provider evidence against shared records. Prior unresolved Resend 404
cases are not evidence that mail was unsent and must not become eligible again.
Old shipping keys remain retained, but **current shipping authority is SQL**;
Phase 6 must not overwrite current SQL receipts from that inactive Redis copy.

Private evidence:

- `.local/migration/2026-11-27T16-55-18-962Z/` — encrypted complete baseline.
- `.local/migration/phase5-preflight-1795797290719/` — production/approval,
  acceptance and held-payment resolution evidence.
- [Phase 1 source/retention register](neon-redis-phase-1.md) — provider identifiers,
  exact idempotency constructions, deadlines and legacy local-artifact cases.

## Implementation requirements

1. Add versioned schema for durable receipts/outbox/jobs, consent/suppression,
   campaigns, restock and conversations as each importer/adapter is built.
2. Preserve each recipient/audience's original frozen message, provider ID,
   idempotency identifier, attempt count, first-attempt time and deadline. Keep
   missing/ambiguous outcomes non-actionable pending reconciliation.
3. Enforce unique business-action identifiers in SQL, not Redis-only locks.
   Business state and scheduled work must commit together. A provider call and a
   SQL commit are not atomic; accepted-but-unpersisted results must not be blindly
   replayed or granted a fresh retry window.
4. Keep the existing Phase 5 payment-attempt guards intact. Replacing the legacy
   notification handler with per-recipient durable jobs must not reset historical
   guards, stock allocations, redemption state or accepted-message eligibility.
5. Audit cron handlers, callbacks, provider webhooks, API routes and manual/private
   campaign scripts. The thank-you CLI now uses the authoritative production
   order API for completion checks; its campaign receipts are still Redis.
6. Preserve absolute recovery/unsubscribe expiries, consent and suppression
   semantics. Expired links must not be revived; opt-outs must remain enforced.
7. Add explicit conversation expiry/cleanup only after the owner chooses policy;
   keep customer content out of source control and normal previews/tests.

## Cutover dependencies

Use one authoritative writer for each switched domain. Pause/drain all relevant
senders and callbacks before final reconciliation. If payment workers need to be
paused, keep SQL ingestion open and keep `ORDER_STORE=postgres` /
`PAYSTACK_EVENT_STORE=postgres`; do not return to legacy Redis authority.

The pause must cover affected review outreach/reward jobs, checkout follow-ups,
cart emails, restock/campaign tools and any custom-design notification paths
found in the provider-call audit. A process flag does not fence already-running
requests or authenticated old deployments.

Require source/count/checksum verification, zero unexplained quarantines,
duplicate/provider-acceptance failure tests, opt-out/active-link checks and
separate production-cutover acceptance. Recovery remains unverified under the
Phase 5 accepted limitation; neither that fact nor a deployed schema proves a
Phase 6 restore or authorises retrospective message retries.
