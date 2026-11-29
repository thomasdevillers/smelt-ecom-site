import { eq, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as s from "../../lib/db/schema";
import { canonical } from "./review-custom-plan";
import { sha256 } from "./baseline";
import { ImportConflict } from "./review-custom-write";
import type { FollowupImport, FollowupPlan } from "./followup-plan";
type Database = PgDatabase<PgQueryResultHKT, typeof s>;
const hash = (row: unknown) => sha256(canonical(row));
const key = (row: FollowupImport) => `phase6:followups:${row.environment}`;
function normalize(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  if (Array.isArray(raw)) return raw.map(normalize);
  return Object.fromEntries(
    Object.entries(raw).map(([key, value]) => [
      key,
      key === "payload"
        ? value
        : typeof value === "string" && (key.endsWith("At") || key === "leaseUntil")
          ? new Date(value).toISOString()
          : normalize(value),
    ]),
  );
}
async function target(db: Database, environment: "live" | "test"): Promise<FollowupImport> {
  const leads = await db
    .select()
    .from(s.followupLeads)
    .where(eq(s.followupLeads.environment, environment));
  const due = await db
    .select()
    .from(s.followupDue)
    .where(eq(s.followupDue.environment, environment));
  const notices = await db
    .select()
    .from(s.followupNotices)
    .where(eq(s.followupNotices.environment, environment));
  return {
    environment,
    leads: leads.sort((a, b) => a.id.localeCompare(b.id)),
    due: due.sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`)),
    notices: notices.sort((a, b) => a.emailHash.localeCompare(b.emailHash)),
  };
}
const same = (a: unknown, b: unknown) => canonical(normalize(a)) === canonical(normalize(b));
export async function applyFollowupPlan(db: Database, plan: FollowupPlan, baseline?: FollowupPlan) {
  if (
    plan.rejected.length ||
    baseline?.rejected.length ||
    plan.baselineDigest !== (baseline?.digest ?? null) ||
    baseline?.records.some(
      (old) => !plan.records.some((row) => row.environment === old.environment),
    )
  )
    throw new ImportConflict();
  const counts = { inserted: 0, checkpointed: 0, reconciled: 0 };
  for (const row of plan.records) {
    const result = await db.transaction(async (tx) => {
      const id = key(row);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${id}, 0))`);
      const [checkpoint] = await tx
        .select()
        .from(s.migrationImports)
        .where(eq(s.migrationImports.id, id));
      const found = await target(tx, row.environment);
      // Even an unchanged checkpoint must verify target coherence, not bless
      // application writes or a partially modified destination.
      if (checkpoint?.sourceHash === hash(row)) {
        if (checkpoint.targetTable !== "followup_leads" || !same(found, row))
          throw new ImportConflict();
        return "checkpointed" as const;
      }
      const old = baseline?.records.find((v) => v.environment === row.environment);
      if (
        checkpoint
          ? !old ||
            checkpoint.sourceHash !== hash(old) ||
            checkpoint.targetTable !== "followup_leads" ||
            !same(found, old)
          : found.leads.length || found.due.length || found.notices.length
      )
        throw new ImportConflict();
      if (old) {
        // A missing expiring body must actually have expired before it can be
        // removed from SQL. Absence alone is not approval to discard history.
        const observed = Date.now();
        if (
          old.leads.some(
            (v) =>
              !row.leads.some((next) => next.id === v.id) && Date.parse(v.expiresAt) > observed,
          ) ||
          old.notices.some(
            (v) =>
              !row.notices.some((next) => next.emailHash === v.emailHash) &&
              Date.parse(v.expiresAt) > observed,
          )
        )
          throw new ImportConflict();
      }
      await tx
        .insert(s.environments)
        .values({ id: row.environment, paymentMode: row.environment })
        .onConflictDoNothing();
      const [namespace] = await tx
        .select()
        .from(s.environments)
        .where(eq(s.environments.id, row.environment));
      if (namespace.paymentMode !== row.environment) throw new ImportConflict();
      // This namespace replacement is allowed only against the verified exact
      // prior checkpoint, with runtime paused by the CLI. No provider methods run.
      if (old) {
        await tx.delete(s.followupDue).where(eq(s.followupDue.environment, row.environment));
        await tx
          .delete(s.followupNotices)
          .where(eq(s.followupNotices.environment, row.environment));
        await tx.delete(s.followupLeads).where(eq(s.followupLeads.environment, row.environment));
      }
      if (row.leads.length) await tx.insert(s.followupLeads).values(row.leads);
      if (row.due.length) await tx.insert(s.followupDue).values(row.due);
      if (row.notices.length) await tx.insert(s.followupNotices).values(row.notices);
      await tx
        .insert(s.migrationImports)
        .values({
          id,
          sourceHash: hash(row),
          archiveChecksum: plan.archiveChecksum,
          targetTable: "followup_leads",
          importedAt: new Date().toISOString(),
        })
        .onConflictDoUpdate({
          target: s.migrationImports.id,
          set: { sourceHash: hash(row), archiveChecksum: plan.archiveChecksum },
        });
      return checkpoint ? ("reconciled" as const) : ("inserted" as const);
    });
    counts[result]++;
  }
  return counts;
}
export async function verifyFollowupPlan(db: Database, plan: FollowupPlan) {
  if (plan.rejected.length) throw new ImportConflict();
  const mismatches: string[] = [];
  await db.transaction(async (tx) => {
    await tx.execute(sql`set transaction isolation level repeatable read read only`);
    for (const environment of ["live", "test"] as const) {
      const found = await target(tx, environment),
        row = plan.records.find((v) => v.environment === environment);
      if (row ? !same(found, row) : found.leads.length || found.due.length || found.notices.length)
        mismatches.push(`followups:${environment}`);
    }
  });
  return {
    valid: !mismatches.length,
    leads: plan.records.reduce((n, row) => n + row.leads.length, 0),
    due: plan.records.reduce((n, row) => n + row.due.length, 0),
    notices: plan.records.reduce((n, row) => n + row.notices.length, 0),
    mismatches,
  };
}
