import { eq, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as s from "../../lib/db/schema";
import { sha256 } from "./baseline";
import { canonical } from "./review-custom-plan";
import { ImportConflict } from "./review-custom-write";
import type { ReviewOutreachImport, ReviewOutreachPlan } from "./review-outreach-plan";
type Database = PgDatabase<PgQueryResultHKT, typeof s>;
const hash = (value: unknown) => sha256(canonical(value));
const key = (row: ReviewOutreachImport) => `phase6:review-outreach:${row.environment}`;
function normalize(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  if (Array.isArray(raw)) return raw.map(normalize);
  return Object.fromEntries(
    Object.entries(raw).map(([key, value]) => [
      key,
      key === "payload" || key === "message"
        ? value
        : typeof value === "string" && (key.endsWith("At") || key === "leaseUntil")
          ? new Date(value).toISOString()
          : normalize(value),
    ]),
  );
}
const same = (a: unknown, b: unknown) => canonical(normalize(a)) === canonical(normalize(b));
const valid = (plan: ReviewOutreachPlan) =>
  !plan.rejected.length && plan.digest === sha256(canonical({ ...plan, digest: undefined }));
async function target(db: Database, environment: "live" | "test"): Promise<ReviewOutreachImport> {
  const receipts = await db
    .select()
    .from(s.reviewOutreachReceipts)
    .where(eq(s.reviewOutreachReceipts.environment, environment));
  const history = await db
    .select()
    .from(s.reviewCampaignHistory)
    .where(eq(s.reviewCampaignHistory.environment, environment));
  return {
    environment,
    receipts: receipts.sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`)),
    history: history.sort((a, b) =>
      `${a.campaign}:${a.kind}:${a.referenceHash}`.localeCompare(
        `${b.campaign}:${b.kind}:${b.referenceHash}`,
      ),
    ),
  };
}
export async function applyReviewOutreachPlan(
  db: Database,
  plan: ReviewOutreachPlan,
  baseline?: ReviewOutreachPlan,
) {
  if (
    !valid(plan) ||
    (baseline && !valid(baseline)) ||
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
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${id},0))`);
      const [checkpoint] = await tx
        .select()
        .from(s.migrationImports)
        .where(eq(s.migrationImports.id, id));
      const found = await target(tx, row.environment),
        old = baseline?.records.find((v) => v.environment === row.environment);
      if (checkpoint?.sourceHash === hash(row)) {
        if (checkpoint.targetTable !== "review_outreach_receipts" || !same(found, row))
          throw new ImportConflict();
        return "checkpointed" as const;
      }
      if (
        checkpoint
          ? !old ||
            checkpoint.sourceHash !== hash(old) ||
            checkpoint.targetTable !== "review_outreach_receipts" ||
            !same(found, old)
          : found.receipts.length || found.history.length
      )
        throw new ImportConflict();
      if (
        old &&
        (old.receipts.some((v) => {
          const next = row.receipts.find((n) => n.kind === v.kind && n.id === v.id);
          return (
            !next ||
            next.idempotencyKey !== v.idempotencyKey ||
            (v.state !== "manual_review" && !same(next, v)) ||
            next.firstAttemptAt !== v.firstAttemptAt ||
            (v.message && canonical(next.message) !== canonical(v.message))
          );
        }) ||
          old.history.some((v) => !row.history.some((n) => same(n, v))))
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
      if (old) {
        await tx
          .delete(s.reviewCampaignHistory)
          .where(eq(s.reviewCampaignHistory.environment, row.environment));
        await tx
          .delete(s.reviewOutreachReceipts)
          .where(eq(s.reviewOutreachReceipts.environment, row.environment));
      }
      if (row.receipts.length) await tx.insert(s.reviewOutreachReceipts).values(row.receipts);
      if (row.history.length) await tx.insert(s.reviewCampaignHistory).values(row.history);
      await tx
        .insert(s.migrationImports)
        .values({
          id,
          sourceHash: hash(row),
          archiveChecksum: plan.archiveChecksum,
          targetTable: "review_outreach_receipts",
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
export async function verifyReviewOutreachPlan(db: Database, plan: ReviewOutreachPlan) {
  if (!valid(plan)) throw new ImportConflict();
  const mismatches: string[] = [];
  await db.transaction(async (tx) => {
    await tx.execute(sql`set transaction isolation level repeatable read read only`);
    for (const environment of ["live", "test"] as const) {
      const found = await target(tx, environment),
        row = plan.records.find((v) => v.environment === environment);
      if (row ? !same(found, row) : found.receipts.length || found.history.length)
        mismatches.push(`review-outreach:${environment}`);
    }
  });
  return {
    valid: !mismatches.length,
    receipts: plan.records.reduce((n, row) => n + row.receipts.length, 0),
    history: plan.records.reduce((n, row) => n + row.history.length, 0),
    mismatches,
  };
}
