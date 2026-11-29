import { sql } from "drizzle-orm";
import { check, integer, jsonb, pgTable, primaryKey, text, uniqueIndex } from "drizzle-orm/pg-core";
import { environments } from "./schema";
import type { CustomerCampaignMessage, CustomerCampaignReceipt } from "../customerCampaignTypes";
const environment = () =>
  text("environment")
    .notNull()
    .references(() => environments.id);
export const customerCampaignReceipts = pgTable(
  "customer_campaign_receipts",
  {
    environment: environment(),
    campaign: text("campaign").notNull(),
    recipientHash: text("recipient_hash").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    payload: jsonb("payload").$type<CustomerCampaignReceipt>().notNull(),
    message: jsonb("message").$type<CustomerCampaignMessage>(),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.campaign, t.recipientHash] }),
    uniqueIndex("customer_campaign_idempotency").on(t.environment, t.idempotencyKey),
    check("customer_campaign_recipient", sql`${t.recipientHash} ~ '^[a-f0-9]{64}$'`),
    check(
      "customer_campaign_payload",
      sql`(jsonb_typeof(${t.payload}) = 'object' and ${t.payload}->>'status' in ('pending','accepted','rejected') and ${t.payload}->>'idempotencyKey' = ${t.idempotencyKey} and jsonb_typeof(${t.payload}->'references') = 'array') is true`,
    ),
    check(
      "customer_campaign_accepted",
      sql`${t.payload}->>'status' <> 'accepted' or (length(${t.payload}->>'emailId') > 0 and length(${t.payload}->>'acceptedAt') > 0) is true`,
    ),
  ],
);
export const customerCampaignAttempts = pgTable(
  "customer_campaign_attempts",
  {
    environment: environment(),
    campaign: text("campaign").notNull(),
    day: text("day").notNull(),
    attempts: integer("attempts").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.campaign, t.day] }),
    check("customer_campaign_day", sql`${t.day} ~ '^\\d{4}-\\d{2}-\\d{2}$'`),
    // A source counter above today's safety cap remains evidence, not reset to 75.
    check("customer_campaign_attempts", sql`${t.attempts} >= 0`),
  ],
);
