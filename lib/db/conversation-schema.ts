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
import type { HatTurn } from "../hatConversations";

const date = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });

// Deployment ownership is not a payment mode: never relabel production as live.
export const hatConversations = pgTable(
  "hat_conversations",
  {
    deployment: text("deployment").notNull(),
    id: text("id").notNull(),
    firstQuestion: text("first_question").notNull(),
    startedAt: date("started_at").notNull(),
    updatedAt: date("updated_at").notNull(),
    turnCount: integer("turn_count").notNull(),
    expiresAt: date("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.deployment, t.id] }),
    check("hat_conversation_turn_count", sql`${t.turnCount} >= 0`),
    check("hat_conversation_dates", sql`${t.updatedAt} >= ${t.startedAt}`),
    check(
      "hat_conversation_retention",
      sql`${t.expiresAt} = ${t.updatedAt} + interval '2160 hours'`,
    ),
    index("hat_conversation_page").on(t.deployment, t.startedAt, t.id),
    index("hat_conversation_expiry").on(t.expiresAt),
  ],
);

export const hatConversationTurns = pgTable(
  "hat_conversation_turns",
  {
    deployment: text("deployment").notNull(),
    conversationId: text("conversation_id").notNull(),
    id: text("id").notNull(),
    sequence: integer("sequence").notNull(),
    askedAt: date("asked_at").notNull(),
    finishedAt: date("finished_at"),
    status: text("status", { enum: ["pending", "answered", "error"] }).notNull(),
    payload: jsonb("payload").$type<HatTurn>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.deployment, t.conversationId, t.id] }),
    foreignKey({
      columns: [t.deployment, t.conversationId],
      foreignColumns: [hatConversations.deployment, hatConversations.id],
    }).onDelete("cascade"),
    uniqueIndex("hat_turn_sequence").on(t.deployment, t.conversationId, t.sequence),
    check("hat_turn_sequence_positive", sql`${t.sequence} > 0`),
    check("hat_turn_status", sql`${t.status} in ('pending','answered','error')`),
    check(
      "hat_turn_payload_identity",
      sql`(jsonb_typeof(${t.payload}) = 'object' and ${t.payload}->>'id' = ${t.id}
        and (${t.payload}->>'sequence')::integer = ${t.sequence}
        and ${t.payload}->>'status' = ${t.status}
        and (${t.payload}->>'askedAt')::timestamptz = ${t.askedAt}
        and ((${t.payload}->>'finishedAt')::timestamptz is not distinct from ${t.finishedAt})
        and length(${t.payload}->>'question') > 0) is true`,
    ),
    check(
      "hat_turn_completion",
      sql`(${t.status} = 'pending' and ${t.finishedAt} is null)
        or (${t.status} <> 'pending' and ${t.finishedAt} >= ${t.askedAt})`,
    ),
  ],
);
