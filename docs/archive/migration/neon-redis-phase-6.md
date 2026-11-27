# Phase 6 — communication history and durable jobs

Status — **27 November 2026:** owner decisions recorded and the independent
saved-conversation slice is implemented/tested locally; production schema/import/
switch are pending. Receipt/outbox and remaining communication adapters are not
yet switched. Orders/payment ingestion are already
live on Neon under the completed [Phase 5 cutover](neon-redis-phase-5.md).
Communication receipts, opt-outs, campaign state and saved conversations still
use their existing stores. Start with [current migration status](../../migration-status.md).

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
This is not yet a production cutover result.

## Other discovered source families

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
