import { sql } from "drizzle-orm";
import {
  check,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { environments } from "./schema";
import type {
  ReviewOutreachMessage,
  ReviewOutreachReceipt,
  ReviewCampaignReceipt,
  ReviewCampaignDelivery,
} from "../reviewOutreachTypes";
const environment = () =>
  text("environment")
    .notNull()
    .references(() => environments.id);
const date = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });
export const reviewOutreachReceipts = pgTable(
  "review_outreach_receipts",
  {
    environment: environment(),
    kind: text("kind", { enum: ["request", "reward"] }).notNull(),
    id: text("id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    payload: jsonb("payload").$type<ReviewOutreachReceipt>().notNull(),
    state: text("state", {
      enum: ["queued", "sending", "retry", "accepted", "terminal", "manual_review"],
    }).notNull(),
    message: jsonb("message").$type<ReviewOutreachMessage>(),
    firstAttemptAt: date("first_attempt_at"),
    deadlineAt: date("deadline_at"),
    availableAt: date("available_at"),
    attempts: integer("attempts").notNull().default(0),
    leaseToken: text("lease_token"),
    leaseUntil: date("lease_until"),
    reason: text("reason"),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.kind, t.id] }),
    uniqueIndex("review_outreach_idempotency").on(t.environment, t.idempotencyKey),
    check("review_outreach_kind", sql`${t.kind} in ('request','reward')`),
    check(
      "review_outreach_identity",
      sql`(${t.kind} = 'request' and ${t.id} ~ '^[a-f0-9]{64}$') or (${t.kind} = 'reward' and length(${t.id}) between 1 and 256)`,
    ),
    check(
      "review_outreach_state",
      sql`${t.state} in ('queued','sending','retry','accepted','terminal','manual_review')`,
    ),
    check(
      "review_outreach_payload",
      sql`(jsonb_typeof(${t.payload}) = 'object' and ${t.payload}->>'status' in ('pending','accepted','skipped','manual')) is true`,
    ),
    check(
      "review_outreach_accepted",
      sql`(${t.state} = 'accepted') = (${t.payload}->>'status' = 'accepted')`,
    ),
    check(
      "review_outreach_provider",
      sql`${t.state} <> 'accepted' or (length(${t.payload}->>'id') > 0 and length(${t.payload}->>'acceptedAt') > 0) is true`,
    ),
    check("review_outreach_attempts", sql`${t.attempts} >= 0`),
    check(
      "review_outreach_deadline",
      sql`(${t.firstAttemptAt} is null and ${t.deadlineAt} is null) or (${t.deadlineAt} = ${t.firstAttemptAt} + interval '23 hours') is true`,
    ),
    check(
      "review_outreach_active",
      sql`${t.state} not in ('queued','sending','retry') or (${t.payload}->>'status' = 'pending' and jsonb_typeof(${t.message}) = 'object' and ${t.firstAttemptAt} is not null and ${t.availableAt} is not null) is true`,
    ),
    check(
      "review_outreach_lease",
      sql`(${t.state} = 'sending' and ${t.leaseToken} is not null and ${t.leaseUntil} is not null) or (${t.state} <> 'sending' and ${t.leaseToken} is null and ${t.leaseUntil} is null)`,
    ),
  ],
);
export const reviewCampaignHistory = pgTable(
  "review_campaign_history",
  {
    environment: environment(),
    campaign: text("campaign").notNull(),
    kind: text("kind", { enum: ["request", "delivery"] }).notNull(),
    referenceHash: text("reference_hash").notNull(),
    payload: jsonb("payload").$type<ReviewCampaignReceipt | ReviewCampaignDelivery>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.campaign, t.kind, t.referenceHash] }),
    check("review_campaign_kind", sql`${t.kind} in ('request','delivery')`),
    check("review_campaign_reference", sql`${t.referenceHash} ~ '^[a-f0-9]{64}$'`),
    check(
      "review_campaign_payload",
      sql`(jsonb_typeof(${t.payload}) = 'object' and length(${t.payload}->>'status') > 0) is true`,
    ),
  ],
);
