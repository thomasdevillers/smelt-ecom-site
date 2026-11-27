# Phase 6 — communication history and durable jobs

Status — **27 November 2026:** the saved-conversation slice is **live on Neon**
after the completed paused cutover below. Receipt/outbox and remaining
communication adapters are not yet switched. Orders/payment ingestion are already
live on Neon under the completed [Phase 5 cutover](neon-redis-phase-5.md).
Communication receipts, opt-outs and campaign state still use Redis.
Start with [current migration status](../../migration-status.md).

## Owner decisions received

The owner explicitly confirmed **all 455 unnamespaced communication keys are
live** and selected **90 days** of saved-conversation retention, measured from the
last recorded activity rather than import time. The private decision record and
offline aggregate audit are in `.local/migration/phase6-resume-2026-11-27/`.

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

### Order-confirmation receipt/outbox candidate

The next independently staged slice is implemented and **paused on Redis for
final reconciliation**, not yet selected on SQL. `ORDER_NOTIFICATION_STORE` defaults to Redis; switching requires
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

Cutover must pause notifications, order mutations and payment processing together
while retaining SQL ingestion; drain old invocations, refresh/reconcile sources,
verify, select SQL while paused, then resume only after private acceptance.
Initial imports may not run once SQL is authoritative; subsequent changes
require a paused exact-baseline reconciliation. Historical receipts are never
enqueued, and no new retry windows are granted.

### Next audit-history slice (local only)

The latest email-audit snapshot and permanent handled markers have an independent
opt-in SQL adapter (`EMAIL_AUDIT_STORE`, `EMAIL_AUDIT_PAUSED`), importer and
synthetic tests. Unapplied migration `0008_email_audit_history` adds two tables.
The read-only 18:38 UTC capture plans **one report and one handled marker**, with
zero quarantines; planning does not call Paystack or send email. Latest full suite:
**1,009 passed, 32 skipped**, full lint passed. This work is **not** part of pinned
notification deployment `307c682` and does not change production authority.
The purchase ledger read remains Redis until Phase 7; receipt reads already follow
the independently selected order-notification store.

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
