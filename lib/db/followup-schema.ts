import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { environments } from "./schema";
import type { FollowupLead, FollowupNotice } from "../checkout/checkoutFollowup";
const date = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });
const environment = () =>
  text("environment")
    .notNull()
    .references(() => environments.id);
export const followupLeads = pgTable(
  "followup_leads",
  {
    environment: environment(),
    id: text("id").notNull(),
    payload: jsonb("payload").$type<FollowupLead>().notNull(),
    expiresAt: date("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.id] }),
    index("followup_lead_expiry").on(t.expiresAt),
    check(
      "followup_lead_identity",
      sql`(${t.payload}->>'id' = ${t.id} and jsonb_typeof(${t.payload}) = 'object') is true`,
    ),
  ],
);
// Queue membership can outlive its expiring lead in Redis. Preserve and prune
// those entries, rather than invent a foreign-key parent or restart retention.
export const followupDue = pgTable(
  "followup_due",
  {
    environment: environment(),
    kind: text("kind", { enum: ["owner", "customer"] }).notNull(),
    id: text("id").notNull(),
    dueAt: date("due_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.kind, t.id] }),
    check("followup_due_kind", sql`${t.kind} in ('owner','customer')`),
    index("followup_due_time").on(t.environment, t.kind, t.dueAt),
  ],
);
export const followupNotices = pgTable(
  "followup_notices",
  {
    environment: environment(),
    emailHash: text("email_hash").notNull(),
    payload: jsonb("payload").$type<FollowupNotice>().notNull(),
    expiresAt: date("expires_at").notNull(),
    state: text("state", {
      enum: ["queued", "sending", "retry", "accepted", "manual_review"],
    }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    availableAt: date("available_at"),
    deadlineAt: date("deadline_at").notNull(),
    leaseToken: text("lease_token"),
    leaseUntil: date("lease_until"),
    reason: text("reason"),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.emailHash] }),
    index("followup_notice_expiry").on(t.expiresAt),
    check("followup_notice_hash", sql`${t.emailHash} ~ '^[a-f0-9]{64}$'`),
    check(
      "followup_notice_state",
      sql`${t.state} in ('queued','sending','retry','accepted','manual_review')`,
    ),
    check("followup_notice_attempts", sql`${t.attempts} >= 0`),
    check(
      "followup_notice_payload",
      sql`(jsonb_typeof(${t.payload}) = 'object' and jsonb_typeof(${t.payload}->'lead') = 'object' and jsonb_typeof(${t.payload}->'message') = 'object' and jsonb_typeof(${t.payload}->'startedAt') = 'number' and jsonb_typeof(${t.payload}->'delivered') = 'boolean') is true`,
    ),
    check(
      "followup_notice_delivered",
      sql`((${t.state} = 'accepted') = ((${t.payload}->>'delivered')::boolean)) is true`,
    ),
    check(
      "followup_notice_deadline",
      sql`${t.deadlineAt} = to_timestamp((${t.payload}->>'startedAt')::double precision / 1000) + interval '23 hours'`,
    ),
    check(
      "followup_notice_lease",
      sql`(${t.state} = 'sending' and ${t.leaseToken} is not null and ${t.leaseUntil} is not null) or (${t.state} <> 'sending' and ${t.leaseToken} is null and ${t.leaseUntil} is null)`,
    ),
  ],
);
