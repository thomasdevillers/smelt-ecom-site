import { eq, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as s from "../../lib/db/schema";
import { canonical } from "./review-custom-plan";
import { sha256 } from "./baseline";
import { ImportConflict } from "./review-custom-write";
import type { EmailAuditImport, EmailAuditPlan } from "./email-audit-plan";
type Database = PgDatabase<PgQueryResultHKT, typeof s>;
const hash = (value: unknown) => sha256(canonical(value));
async function current(db: Database, environment: string): Promise<EmailAuditImport> {
  const [report] = await db
    .select()
    .from(s.emailAuditReports)
    .where(eq(s.emailAuditReports.environment, environment));
  const handled = await db
    .select()
    .from(s.emailAuditResolutions)
    .where(eq(s.emailAuditResolutions.environment, environment));
  return {
    environment: environment as "live" | "test",
    report: report?.report ?? null,
    handled: Object.fromEntries(
      handled.map((row) => [row.reference, new Date(row.handledAt).toISOString()]),
    ),
  };
}
const normalize = (row: EmailAuditImport) => ({
  ...row,
  handled: Object.fromEntries(
    Object.entries(row.handled).map(([ref, at]) => [ref, new Date(at).toISOString()]),
  ),
});
export async function applyEmailAuditPlan(
  db: Database,
  plan: EmailAuditPlan,
  baseline?: EmailAuditPlan,
) {
  if (
    plan.rejected.length ||
    baseline?.rejected.length ||
    (baseline && plan.baselineDigest !== baseline.digest)
  )
    throw new ImportConflict();
  const result = { inserted: 0, checkpointed: 0, reconciled: 0 };
  for (const row of plan.records) {
    const outcome = await db.transaction(async (tx) => {
      const id = `phase6:email-audit:${row.environment}`;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${id}, 0))`);
      const [prior] = await tx
        .select()
        .from(s.migrationImports)
        .where(eq(s.migrationImports.id, id));
      if (prior && prior.targetTable !== "email_audit_reports") throw new ImportConflict();
      if (prior?.sourceHash === hash(row)) return "checkpointed" as const;
      const found = await current(tx, row.environment);
      const old = baseline?.records.find((value) => value.environment === row.environment);
      if (
        prior
          ? !old || prior.sourceHash !== hash(old) || canonical(found) !== canonical(normalize(old))
          : found.report !== null || Object.keys(found.handled).length > 0
      )
        throw new ImportConflict();
      if (
        old &&
        (Object.entries(old.handled).some(([ref, at]) => row.handled[ref] !== at) ||
          (old.report &&
            (!row.report || Date.parse(row.report.ranAt) < Date.parse(old.report.ranAt))))
      )
        throw new ImportConflict();
      await tx
        .insert(s.environments)
        .values({ id: row.environment, paymentMode: row.environment })
        .onConflictDoNothing();
      const [namespace] = await tx
        .select()
        .from(s.environments)
        .where(eq(s.environments.id, row.environment));
      if (namespace.paymentMode !== row.environment) throw new ImportConflict();
      if (row.report)
        await tx
          .insert(s.emailAuditReports)
          .values({ environment: row.environment, ranAt: row.report.ranAt, report: row.report })
          .onConflictDoUpdate({
            target: s.emailAuditReports.environment,
            set: { ranAt: row.report.ranAt, report: row.report },
          });
      for (const [reference, handledAt] of Object.entries(row.handled)) {
        if (old?.handled[reference]) continue;
        await tx
          .insert(s.emailAuditResolutions)
          .values({ environment: row.environment, reference, handledAt });
      }
      await tx
        .insert(s.migrationImports)
        .values({
          id,
          sourceHash: hash(row),
          archiveChecksum: plan.archiveChecksum,
          targetTable: "email_audit_reports",
          importedAt: new Date().toISOString(),
        })
        .onConflictDoUpdate({
          target: s.migrationImports.id,
          set: { sourceHash: hash(row), archiveChecksum: plan.archiveChecksum },
        });
      return prior ? ("reconciled" as const) : ("inserted" as const);
    });
    result[outcome]++;
  }
  return result;
}
export async function verifyEmailAuditPlan(db: Database, plan: EmailAuditPlan) {
  if (plan.rejected.length) throw new ImportConflict();
  const mismatches: string[] = [];
  await db.transaction(async (tx) => {
    await tx.execute(sql`set transaction isolation level repeatable read read only`);
    const reports = await tx
      .select({ environment: s.emailAuditReports.environment })
      .from(s.emailAuditReports);
    const resolutions = await tx
      .select({ environment: s.emailAuditResolutions.environment })
      .from(s.emailAuditResolutions);
    const expected = new Set(plan.records.map((row) => row.environment));
    for (const row of [...reports, ...resolutions])
      if (!expected.has(row.environment as "live" | "test"))
        mismatches.push("unexpected-namespace");
    for (const row of plan.records)
      if (canonical(await current(tx, row.environment)) !== canonical(normalize(row)))
        mismatches.push(row.environment);
  });
  return {
    valid: mismatches.length === 0,
    reports: plan.records.filter((row) => row.report).length,
    handled: plan.records.reduce((total, row) => total + Object.keys(row.handled).length, 0),
    mismatches,
  };
}
