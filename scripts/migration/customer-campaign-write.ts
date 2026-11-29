import { and, eq, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as s from "../../lib/db/schema";
import { canonical } from "./review-custom-plan";
import { sha256 } from "./baseline";
import { ImportConflict } from "./review-custom-write";
import type { CustomerCampaignImport, CustomerCampaignPlan } from "./customer-campaign-plan";
type Database = PgDatabase<PgQueryResultHKT, typeof s>;
const hash = (row: unknown) => sha256(canonical(row));
const key = (row: CustomerCampaignImport) =>
  `phase6:customer-campaign:${row.environment}:${row.campaign}`;
async function target(db: Database, row: CustomerCampaignImport): Promise<CustomerCampaignImport> {
  const receipts = await db
    .select()
    .from(s.customerCampaignReceipts)
    .where(
      and(
        eq(s.customerCampaignReceipts.environment, row.environment),
        eq(s.customerCampaignReceipts.campaign, row.campaign),
      ),
    );
  const attempts = await db
    .select()
    .from(s.customerCampaignAttempts)
    .where(
      and(
        eq(s.customerCampaignAttempts.environment, row.environment),
        eq(s.customerCampaignAttempts.campaign, row.campaign),
      ),
    );
  return {
    environment: row.environment,
    campaign: row.campaign,
    receipts: receipts.sort((a, b) => a.recipientHash.localeCompare(b.recipientHash)),
    attempts: attempts.sort((a, b) => a.day.localeCompare(b.day)),
  };
}
function valid(plan: CustomerCampaignPlan) {
  return !plan.rejected.length && plan.digest === sha256(canonical({ ...plan, digest: undefined }));
}
export async function applyCustomerCampaignPlan(
  db: Database,
  plan: CustomerCampaignPlan,
  baseline?: CustomerCampaignPlan,
) {
  if (
    !valid(plan) ||
    (baseline && !valid(baseline)) ||
    plan.baselineDigest !== (baseline?.digest ?? null) ||
    baseline?.records.some((old) => !plan.records.some((row) => key(row) === key(old)))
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
      const found = await target(tx, row),
        old = baseline?.records.find((v) => key(v) === id);
      if (checkpoint?.sourceHash === hash(row)) {
        if (
          checkpoint.targetTable !== "customer_campaign_receipts" ||
          canonical(found) !== canonical(row)
        )
          throw new ImportConflict();
        return "checkpointed" as const;
      }
      if (
        checkpoint
          ? !old ||
            checkpoint.sourceHash !== hash(old) ||
            checkpoint.targetTable !== "customer_campaign_receipts" ||
            canonical(found) !== canonical(old)
          : found.receipts.length || found.attempts.length
      )
        throw new ImportConflict();
      if (
        old &&
        (old.receipts.some((v) => {
          const next = row.receipts.find((n) => n.recipientHash === v.recipientHash);
          return (
            !next ||
            (v.payload.status !== "pending" && canonical(next) !== canonical(v)) ||
            next.payload.startedAt !== v.payload.startedAt ||
            next.payload.email !== v.payload.email ||
            canonical(next.payload.references) !== canonical(v.payload.references) ||
            (v.message !== null && canonical(next.message) !== canonical(v.message)) ||
            next.idempotencyKey !== v.idempotencyKey
          );
        }) ||
          old.attempts.some(
            (v) => (row.attempts.find((n) => n.day === v.day)?.attempts ?? -1) < v.attempts,
          ))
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
          .delete(s.customerCampaignReceipts)
          .where(
            and(
              eq(s.customerCampaignReceipts.environment, row.environment),
              eq(s.customerCampaignReceipts.campaign, row.campaign),
            ),
          );
        await tx
          .delete(s.customerCampaignAttempts)
          .where(
            and(
              eq(s.customerCampaignAttempts.environment, row.environment),
              eq(s.customerCampaignAttempts.campaign, row.campaign),
            ),
          );
      }
      if (row.receipts.length) await tx.insert(s.customerCampaignReceipts).values(row.receipts);
      if (row.attempts.length) await tx.insert(s.customerCampaignAttempts).values(row.attempts);
      await tx
        .insert(s.migrationImports)
        .values({
          id,
          sourceHash: hash(row),
          archiveChecksum: plan.archiveChecksum,
          targetTable: "customer_campaign_receipts",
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
export async function verifyCustomerCampaignPlan(db: Database, plan: CustomerCampaignPlan) {
  if (!valid(plan)) throw new ImportConflict();
  const mismatches: string[] = [];
  await db.transaction(async (tx) => {
    await tx.execute(sql`set transaction isolation level repeatable read read only`);
    for (const row of plan.records)
      if (canonical(await target(tx, row)) !== canonical(row)) mismatches.push(key(row));
    const receipts = await tx.select().from(s.customerCampaignReceipts),
      attempts = await tx.select().from(s.customerCampaignAttempts);
    for (const row of [...receipts, ...attempts]) {
      if (
        !plan.records.some((v) => v.environment === row.environment && v.campaign === row.campaign)
      )
        mismatches.push("unexpected-customer-campaign");
    }
  });
  return {
    valid: !mismatches.length,
    campaigns: plan.records.length,
    receipts: plan.records.reduce((n, row) => n + row.receipts.length, 0),
    counters: plan.records.reduce((n, row) => n + row.attempts.length, 0),
    mismatches,
  };
}
