import { sql } from "drizzle-orm";
import { check, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { environments } from "./schema";
import type { EmailAuditReport } from "../admin/emailAudit";

export const emailAuditReports = pgTable(
  "email_audit_reports",
  {
    environment: text("environment")
      .primaryKey()
      .references(() => environments.id),
    ranAt: timestamp("ran_at", { withTimezone: true, mode: "string" }).notNull(),
    report: jsonb("report").$type<EmailAuditReport>().notNull(),
  },
  (t) => [
    check(
      "email_audit_report_shape",
      sql`(jsonb_typeof(${t.report}) = 'object' and jsonb_typeof(${t.report}->'issues') = 'array') is true`,
    ),
  ],
);

export const emailAuditResolutions = pgTable(
  "email_audit_resolutions",
  {
    environment: text("environment")
      .notNull()
      .references(() => environments.id),
    reference: text("reference").notNull(),
    handledAt: timestamp("handled_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.environment, t.reference] })],
);
