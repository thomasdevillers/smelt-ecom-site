import { eq, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as s from "../../lib/db/schema";
import { sha256 } from "./baseline";
import { canonical } from "./review-custom-plan";
import { ImportConflict } from "./review-custom-write";
import type { CartVoucherImport, CartVoucherPlan } from "./cart-voucher-plan";
type Database = PgDatabase<PgQueryResultHKT, typeof s>;
const hash = (row: unknown) => sha256(canonical(row));
function normalize(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(normalize);
  return Object.fromEntries(
    Object.entries(value).map(([key, raw]) => [
      key,
      key === "payload" || key === "message"
        ? raw
        : typeof raw === "string" && (key.endsWith("At") || key === "leaseUntil")
          ? new Date(raw).toISOString()
          : normalize(raw),
    ]),
  );
}
const same = (a: unknown, b: unknown) => canonical(normalize(a)) === canonical(normalize(b));
const valid = (plan: CartVoucherPlan) =>
  !plan.rejected.length && plan.digest === sha256(canonical({ ...plan, digest: undefined }));
async function target(db: Database, environment: "live" | "test"): Promise<CartVoucherImport> {
  const bodies = await db
      .select()
      .from(s.voucherBodies)
      .where(eq(s.voucherBodies.environment, environment)),
    reservations = await db
      .select()
      .from(s.voucherReservations)
      .where(eq(s.voucherReservations.environment, environment)),
    rewards = await db
      .select()
      .from(s.voucherRewards)
      .where(eq(s.voucherRewards.environment, environment)),
    rewardDue = await db
      .select()
      .from(s.voucherRewardDue)
      .where(eq(s.voucherRewardDue.environment, environment)),
    campaigns = await db
      .select()
      .from(s.cartCampaigns)
      .where(eq(s.cartCampaigns.environment, environment)),
    links = await db.select().from(s.cartLinks).where(eq(s.cartLinks.environment, environment)),
    suppressions = await db
      .select()
      .from(s.cartSuppressions)
      .where(eq(s.cartSuppressions.environment, environment)),
    receipts = await db
      .select()
      .from(s.cartEmailReceipts)
      .where(eq(s.cartEmailReceipts.environment, environment)),
    bindings = await db
      .select()
      .from(s.cartReceiptBindings)
      .where(eq(s.cartReceiptBindings.environment, environment));
  return {
    environment,
    bodies: bodies.sort((a, b) => a.id.localeCompare(b.id)),
    reservations: reservations.sort((a, b) => a.referenceHash.localeCompare(b.referenceHash)),
    rewards: rewards.sort((a, b) => a.reviewId.localeCompare(b.reviewId)),
    rewardDue: rewardDue.sort((a, b) => a.reviewId.localeCompare(b.reviewId)),
    campaigns: campaigns.sort((a, b) => a.id.localeCompare(b.id)),
    links: links.sort((a, b) =>
      `${a.kind}:${a.tokenDigest}`.localeCompare(`${b.kind}:${b.tokenDigest}`),
    ),
    suppressions: suppressions.sort((a, b) => a.emailHash.localeCompare(b.emailHash)),
    receipts: receipts.sort((a, b) => a.id.localeCompare(b.id)),
    bindings: bindings.sort((a, b) =>
      `${a.generation}:${a.step}`.localeCompare(`${b.generation}:${b.step}`),
    ),
  };
}
const nonempty = (row: CartVoucherImport) =>
  row.bodies.length +
  row.reservations.length +
  row.rewards.length +
  row.rewardDue.length +
  row.campaigns.length +
  row.links.length +
  row.suppressions.length +
  row.receipts.length +
  row.bindings.length;
export async function applyCartVoucherPlan(
  db: Database,
  plan: CartVoucherPlan,
  baseline?: CartVoucherPlan,
) {
  if (
    !valid(plan) ||
    (baseline && !valid(baseline)) ||
    plan.baselineDigest !== (baseline?.digest ?? null) ||
    (baseline && !same(plan.records, baseline.records))
  )
    throw new ImportConflict();
  const counts = { inserted: 0, checkpointed: 0, reconciled: 0 };
  for (const row of plan.records) {
    const result = await db.transaction(async (tx) => {
      const id = `phase7:cart-vouchers:${row.environment}`;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${id},0))`);
      const [checkpoint] = await tx
          .select()
          .from(s.migrationImports)
          .where(eq(s.migrationImports.id, id)),
        found = await target(tx, row.environment);
      if (checkpoint) {
        if (
          checkpoint.targetTable !== "voucher_bodies" ||
          checkpoint.sourceHash !== hash(row) ||
          !same(found, row)
        )
          throw new ImportConflict();
        return "checkpointed" as const;
      }
      if (baseline || nonempty(found)) throw new ImportConflict();
      await tx
        .insert(s.environments)
        .values({ id: row.environment, paymentMode: row.environment })
        .onConflictDoNothing();
      const [namespace] = await tx
        .select()
        .from(s.environments)
        .where(eq(s.environments.id, row.environment));
      if (namespace.paymentMode !== row.environment) throw new ImportConflict();
      if (row.bodies.length) await tx.insert(s.voucherBodies).values(row.bodies);
      if (row.reservations.length) await tx.insert(s.voucherReservations).values(row.reservations);
      if (row.rewards.length) await tx.insert(s.voucherRewards).values(row.rewards);
      if (row.rewardDue.length) await tx.insert(s.voucherRewardDue).values(row.rewardDue);
      if (row.campaigns.length) await tx.insert(s.cartCampaigns).values(row.campaigns);
      if (row.links.length) await tx.insert(s.cartLinks).values(row.links);
      if (row.suppressions.length) await tx.insert(s.cartSuppressions).values(row.suppressions);
      if (row.receipts.length) await tx.insert(s.cartEmailReceipts).values(row.receipts);
      if (row.bindings.length) await tx.insert(s.cartReceiptBindings).values(row.bindings);
      await tx
        .insert(s.migrationImports)
        .values({
          id,
          sourceHash: hash(row),
          archiveChecksum: plan.archiveChecksum,
          targetTable: "voucher_bodies",
          importedAt: new Date().toISOString(),
        });
      return "inserted" as const;
    });
    counts[result]++;
  }
  return counts;
}
export async function verifyCartVoucherPlan(db: Database, plan: CartVoucherPlan) {
  if (!valid(plan)) throw new ImportConflict();
  const mismatches: string[] = [];
  await db.transaction(async (tx) => {
    await tx.execute(sql`set transaction isolation level repeatable read read only`);
    for (const environment of ["live", "test"] as const) {
      const found = await target(tx, environment),
        row = plan.records.find((v) => v.environment === environment);
      if (row ? !same(found, row) : nonempty(found))
        mismatches.push(`cart-vouchers:${environment}`);
    }
  });
  return {
    valid: !mismatches.length,
    campaigns: plan.records.reduce((n, row) => n + row.campaigns.length, 0),
    links: plan.records.reduce((n, row) => n + row.links.length, 0),
    receipts: plan.records.reduce((n, row) => n + row.receipts.length, 0),
    voucherBodies: plan.records.reduce((n, row) => n + row.bodies.length, 0),
    reservations: plan.records.reduce((n, row) => n + row.reservations.length, 0),
    mismatches,
  };
}
