import { and, eq, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { EmailAuditReport } from "../admin/emailAudit";
import * as s from "./schema";
type Database = PgDatabase<PgQueryResultHKT, typeof s>;
export function emailAuditDomain(db: Database, environment: "live" | "test") {
  return {
    async save(report: EmailAuditReport) {
      await db.transaction(async (tx) => {
        await tx
          .insert(s.environments)
          .values({ id: environment, paymentMode: environment })
          .onConflictDoNothing();
        await tx
          .insert(s.emailAuditReports)
          .values({ environment, ranAt: report.ranAt, report })
          .onConflictDoUpdate({
            target: s.emailAuditReports.environment,
            set: { ranAt: report.ranAt, report },
            setWhere: sql`${s.emailAuditReports.ranAt} <= excluded.ran_at`,
          });
      });
    },
    async get(): Promise<EmailAuditReport | null> {
      return db.transaction(async (tx) => {
        await tx.execute(sql`set transaction isolation level repeatable read read only`);
        const [stored] = await tx
          .select()
          .from(s.emailAuditReports)
          .where(eq(s.emailAuditReports.environment, environment));
        if (!stored) return null;
        const resolutions = await tx
          .select({ reference: s.emailAuditResolutions.reference })
          .from(s.emailAuditResolutions)
          .where(eq(s.emailAuditResolutions.environment, environment));
        const handled = new Set(resolutions.map((row) => row.reference));
        return {
          ...stored.report,
          issues: stored.report.issues.filter((issue) => !handled.has(issue.reference)),
        };
      });
    },
    async handled(reference: string, handledAt: string) {
      await db.transaction(async (tx) => {
        await tx
          .insert(s.environments)
          .values({ id: environment, paymentMode: environment })
          .onConflictDoNothing();
        await tx
          .insert(s.emailAuditResolutions)
          .values({ environment, reference, handledAt })
          .onConflictDoNothing({
            target: [s.emailAuditResolutions.environment, s.emailAuditResolutions.reference],
          });
      });
    },
    async resolution(reference: string) {
      const [row] = await db
        .select()
        .from(s.emailAuditResolutions)
        .where(
          and(
            eq(s.emailAuditResolutions.environment, environment),
            eq(s.emailAuditResolutions.reference, reference),
          ),
        );
      return row ?? null;
    },
  };
}
