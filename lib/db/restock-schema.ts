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
import type { RestockSignup } from "../restock";
import type { EmailRestockSignup } from "../restockEmail";
const date = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });
export type RestockConfirmationMessage = {
  from: string;
  to: string;
  replyTo: string;
  subject: string;
  text: string;
  html: string;
};
export const restockLists = pgTable(
  "restock_lists",
  {
    environment: text("environment")
      .notNull()
      .references(() => environments.id),
    sourceKey: text("source_key").notNull(),
    channel: text("channel", { enum: ["whatsapp", "email"] }).notNull(),
    expiresAt: date("expires_at"),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.sourceKey] }),
    check("restock_list_channel", sql`${t.channel} in ('whatsapp','email')`),
    check(
      "restock_list_identity",
      sql`(${t.sourceKey} like case when ${t.channel} = 'email' then 'smelt:restock-email:v1:' else 'smelt:restock:v1:' end || ${t.environment} || case when ${t.channel} = 'email' then '' else ':%' end) is true`,
    ),
    check("restock_list_expiry", sql`${t.channel} <> 'email' or ${t.expiresAt} is null`),
    index("restock_list_expiry").on(t.expiresAt),
  ],
);
export const restockRequests = pgTable(
  "restock_requests",
  {
    id: text("id").primaryKey(),
    environment: text("environment").notNull(),
    sourceKey: text("source_key").notNull(),
    sourceId: text("source_id").notNull(),
    payload: jsonb("payload").$type<RestockSignup | EmailRestockSignup>().notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.environment, t.sourceKey],
      foreignColumns: [restockLists.environment, restockLists.sourceKey],
    }).onDelete("cascade"),
    uniqueIndex("restock_request_source").on(t.environment, t.sourceKey, t.sourceId),
    check(
      "restock_request_payload",
      sql`(jsonb_typeof(${t.payload}) = 'object' and ${t.payload}->>'id' = ${t.sourceId}) is true`,
    ),
  ],
);
export const restockConfirmationJobs = pgTable(
  "restock_confirmation_jobs",
  {
    environment: text("environment")
      .notNull()
      .references(() => environments.id),
    id: text("id").notNull(),
    signupId: text("signup_id").references(() => restockRequests.id, { onDelete: "set null" }),
    state: text("state", {
      enum: ["queued", "sending", "retry", "accepted", "manual_review"],
    }).notNull(),
    message: jsonb("message").$type<RestockConfirmationMessage>(),
    providerId: text("provider_id"),
    firstAttemptAt: date("first_attempt_at"),
    deadlineAt: date("deadline_at"),
    availableAt: date("available_at"),
    acceptedAt: date("accepted_at"),
    attempts: integer("attempts").notNull().default(0),
    leaseToken: text("lease_token"),
    leaseUntil: date("lease_until"),
    reason: text("reason"),
    recordedAt: date("recorded_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.id] }),
    index("restock_confirmation_due").on(t.environment, t.state, t.availableAt),
    index("restock_confirmation_deadline").on(t.environment, t.state, t.deadlineAt),
    index("restock_confirmation_signup").on(t.signupId),
    check(
      "restock_confirmation_state",
      sql`${t.state} in ('queued','sending','retry','accepted','manual_review')`,
    ),
    check("restock_confirmation_attempts", sql`${t.attempts} >= 0`),
    check(
      "restock_confirmation_identity",
      sql`(${t.id} ~ ('^restock-confirmation/' || ${t.environment} || '/[a-f0-9]{64}/[a-f0-9]{64}$')) is true`,
    ),
    check(
      "restock_confirmation_accepted",
      sql`${t.state} <> 'accepted' or (length(${t.providerId}) > 0) is true`,
    ),
    check(
      "restock_confirmation_active",
      sql`${t.state} not in ('queued','retry','sending') or (jsonb_typeof(${t.message}) = 'object' and ${t.firstAttemptAt} is not null and ${t.deadlineAt} is not null and ${t.availableAt} is not null) is true`,
    ),
    check(
      "restock_confirmation_deadline",
      sql`(${t.firstAttemptAt} is null and ${t.deadlineAt} is null) or (${t.deadlineAt} = ${t.firstAttemptAt} + interval '23 hours') is true`,
    ),
    check(
      "restock_confirmation_lease",
      sql`(${t.state} = 'sending' and ${t.leaseToken} is not null and ${t.leaseUntil} is not null) or (${t.state} <> 'sending' and ${t.leaseToken} is null and ${t.leaseUntil} is null)`,
    ),
  ],
);
