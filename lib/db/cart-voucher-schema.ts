import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { environments } from "./schema";
import type { VoucherRecord, StoredReward } from "../vouchers";
import type { CartCampaign, Receipt, Message } from "../cartEmailSequence";
const environment = () =>
  text("environment")
    .notNull()
    .references(() => environments.id);
const date = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });

export const voucherBodies = pgTable(
  "voucher_bodies",
  {
    environment: environment(),
    id: text("id").notNull(),
    amountMinor: integer("amount_minor").notNull(),
    payload: jsonb("payload").$type<VoucherRecord>().notNull(),
    physicalExpiresAt: date("physical_expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.id] }),
    check("voucher_body_hash", sql`${t.id} ~ '^[a-f0-9]{64}$'`),
    check(
      "voucher_body_amount",
      sql`(${t.amountMinor} = 5000 and (${t.payload}->>'amount')::integer * 100 = ${t.amountMinor}) is true`,
    ),
    check(
      "voucher_body_source",
      sql`(${t.payload}->>'source' in ('review','abandoned_cart') and jsonb_typeof(${t.payload}) = 'object') is true`,
    ),
    index("voucher_body_expiry").on(t.physicalExpiresAt),
  ],
);
// Permanent identities are separate from TTL-bound bodies. An orphan Redis
// reservation is retained as unknown, never fabricated as a released/paid use.
export const voucherReservations = pgTable(
  "voucher_reservations",
  {
    environment: environment(),
    referenceHash: text("reference_hash").notNull(),
    reference: text("reference"),
    voucherId: text("voucher_id").notNull(),
    state: text("state", { enum: ["held", "paid", "released", "unknown"] }).notNull(),
    amountMinor: integer("amount_minor"),
    reservedAt: date("reserved_at"),
    paidAt: date("paid_at"),
    releasedAt: date("released_at"),
    sourceExpiresAt: date("source_expires_at"),
    sourceValue: text("source_value"),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.referenceHash] }),
    check(
      "voucher_reservation_identity",
      sql`${t.referenceHash} ~ '^[a-f0-9]{64}$' and ${t.voucherId} ~ '^[a-f0-9]{64}$'`,
    ),
    check("voucher_reservation_state", sql`${t.state} in ('held','paid','released','unknown')`),
    check("voucher_reservation_amount", sql`${t.amountMinor} is null or ${t.amountMinor} = 5000`),
    check(
      "voucher_reservation_known",
      sql`${t.state} not in ('held','paid') or (${t.amountMinor} = 5000 and length(${t.reference}) > 0) is true`,
    ),
    index("voucher_reservation_voucher").on(t.environment, t.voucherId),
  ],
);
export const voucherRewards = pgTable(
  "voucher_rewards",
  {
    environment: environment(),
    reviewId: text("review_id").notNull(),
    payload: jsonb("payload").$type<StoredReward>().notNull(),
    physicalExpiresAt: date("physical_expires_at"),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.reviewId] }),
    check("voucher_reward_identity", sql`(${t.payload}->>'reviewId' = ${t.reviewId}) is true`),
  ],
);
export const voucherRewardDue = pgTable(
  "voucher_reward_due",
  {
    environment: environment(),
    reviewId: text("review_id").notNull(),
    dueAt: date("due_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.reviewId] }),
    index("voucher_reward_due_time").on(t.environment, t.dueAt),
  ],
);

export const cartCampaigns = pgTable(
  "cart_campaigns",
  {
    environment: environment(),
    id: text("id").notNull(),
    generation: text("generation").notNull(),
    payload: jsonb("payload").$type<CartCampaign>().notNull(),
    expiresAt: date("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.id] }),
    uniqueIndex("cart_campaign_generation").on(t.environment, t.generation),
    check(
      "cart_campaign_identity",
      sql`(${t.payload}->>'id' = ${t.id} and ${t.generation} ~ '^[a-f0-9]{64}$') is true`,
    ),
    index("cart_campaign_expiry").on(t.expiresAt),
  ],
);
// Unsubscribe links intentionally outlive campaign bodies; do not cascade them
// away or require a parent that has already expired under the source policy.
export const cartLinks = pgTable(
  "cart_links",
  {
    environment: environment(),
    kind: text("kind", { enum: ["recovery", "unsubscribe"] }).notNull(),
    tokenDigest: text("token_digest").notNull(),
    payload: jsonb("payload").$type<string | { email: string; id: string }>().notNull(),
    expiresAt: date("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.kind, t.tokenDigest] }),
    check("cart_link_kind", sql`${t.kind} in ('recovery','unsubscribe')`),
    check("cart_link_digest", sql`${t.tokenDigest} ~ '^[a-f0-9]{64}$'`),
    check(
      "cart_link_payload",
      sql`((${t.kind} = 'recovery' and jsonb_typeof(${t.payload}) = 'string') or (${t.kind} = 'unsubscribe' and jsonb_typeof(${t.payload}) = 'object' and length(${t.payload}->>'email') > 0 and length(${t.payload}->>'id') > 0)) is true`,
    ),
    index("cart_link_expiry").on(t.expiresAt),
  ],
);
export const cartSuppressions = pgTable(
  "cart_suppressions",
  {
    environment: environment(),
    emailHash: text("email_hash").notNull(),
    payload: jsonb("payload").$type<{ at: string; source: string }>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.emailHash] }),
    check("cart_suppression_hash", sql`${t.emailHash} ~ '^[a-f0-9]{64}$'`),
  ],
);
export const cartEmailReceipts = pgTable(
  "cart_email_receipts",
  {
    environment: environment(),
    id: text("id").notNull(),
    campaignId: text("campaign_id").notNull(),
    generation: text("generation").notNull(),
    step: integer("step").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    payload: jsonb("payload").$type<Receipt>(),
    message: jsonb("message").$type<Message>(),
    state: text("state", {
      enum: ["queued", "sending", "retry", "accepted", "manual_review"],
    }).notNull(),
    providerId: text("provider_id"),
    firstAttemptAt: date("first_attempt_at"),
    deadlineAt: date("deadline_at"),
    availableAt: date("available_at"),
    physicalExpiresAt: date("physical_expires_at").notNull(),
    attempts: integer("attempts").notNull().default(0),
    leaseToken: text("lease_token"),
    leaseUntil: date("lease_until"),
    reason: text("reason"),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.id] }),
    uniqueIndex("cart_email_generation_step").on(t.environment, t.generation, t.step),
    check(
      "cart_email_identity",
      sql`${t.id} ~ '^[a-f0-9]{64}$' and ${t.generation} ~ '^[a-f0-9]{64}$' and ${t.step} between 0 and 2`,
    ),
    check(
      "cart_email_state",
      sql`${t.state} in ('queued','sending','retry','accepted','manual_review')`,
    ),
    check("cart_email_attempts", sql`${t.attempts} >= 0`),
    check(
      "cart_email_accepted",
      sql`${t.state} <> 'accepted' or (length(${t.providerId}) > 0 and (${t.payload} is null or (${t.payload}->>'status' = 'accepted' and ${t.payload}->>'id' = ${t.providerId}) is true)) is true`,
    ),
    check(
      "cart_email_deadline",
      sql`(${t.firstAttemptAt} is null and ${t.deadlineAt} is null) or (${t.deadlineAt} = ${t.firstAttemptAt} + interval '23 hours') is true`,
    ),
    check(
      "cart_email_active",
      sql`${t.state} not in ('queued','sending','retry') or (jsonb_typeof(${t.message}) = 'object' and ${t.firstAttemptAt} is not null and ${t.availableAt} is not null and ${t.payload}->>'status' = 'pending') is true`,
    ),
    check(
      "cart_email_lease",
      sql`(${t.state} = 'sending' and ${t.leaseToken} is not null and ${t.leaseUntil} is not null) or (${t.state} <> 'sending' and ${t.leaseToken} is null and ${t.leaseUntil} is null)`,
    ),
    index("cart_email_due").on(t.environment, t.state, t.availableAt),
    index("cart_email_expiry").on(t.physicalExpiresAt),
  ],
);
// A browser lead ID can start another campaign after the old 30-day body expires.
// An old receipt may still occupy the legacy id/step slot for a few more days.
// Bind that accepted/held receipt, rather than sending it again or guessing its
// missing generation. The receipt itself remains one permanent source record.
export const cartReceiptBindings = pgTable(
  "cart_receipt_bindings",
  {
    environment: environment(),
    generation: text("generation").notNull(),
    step: integer("step").notNull(),
    receiptId: text("receipt_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.generation, t.step] }),
    foreignKey({
      columns: [t.environment, t.receiptId],
      foreignColumns: [cartEmailReceipts.environment, cartEmailReceipts.id],
    }),
    check(
      "cart_receipt_binding_identity",
      sql`${t.generation} ~ '^[a-f0-9]{64}$' and ${t.step} between 0 and 2`,
    ),
    index("cart_receipt_binding_source").on(t.environment, t.receiptId),
  ],
);
