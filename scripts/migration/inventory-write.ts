import { eq, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as s from "../../lib/db/schema";
import { sha256 } from "./baseline";
import { canonical } from "./review-custom-plan";
import { ImportConflict } from "./review-custom-write";
import type { InventoryImport, InventoryPlan } from "./inventory-plan";
type Database = PgDatabase<PgQueryResultHKT, typeof s>;
const hash = (row: unknown) => sha256(canonical(row));
function normalize(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(normalize);
  return Object.fromEntries(
    Object.entries(value).map(([key, raw]) => [
      key,
      ["payload", "received"].includes(key)
        ? raw
        : typeof raw === "string" && key.endsWith("At")
          ? new Date(raw).toISOString()
          : normalize(raw),
    ]),
  );
}
const same = (a: unknown, b: unknown) => canonical(normalize(a)) === canonical(normalize(b));
const valid = (plan: InventoryPlan) =>
  !plan.rejected.length && plan.digest === sha256(canonical({ ...plan, digest: undefined }));
async function target(
  db: Database,
  environment: InventoryImport["environment"],
): Promise<InventoryImport> {
  const balances = await db
      .select()
      .from(s.inventoryBalances)
      .where(eq(s.inventoryBalances.environment, environment)),
    batches = await db
      .select()
      .from(s.preorderBatches)
      .where(eq(s.preorderBatches.environment, environment)),
    allocations = await db
      .select()
      .from(s.purchaseAllocations)
      .where(eq(s.purchaseAllocations.environment, environment)),
    legacy = await db
      .select()
      .from(s.legacyStockReservations)
      .where(eq(s.legacyStockReservations.environment, environment)),
    markers = await db
      .select()
      .from(s.inventorySourceMarkers)
      .where(eq(s.inventorySourceMarkers.environment, environment));
  return {
    environment,
    balances,
    batches: batches.sort((a, b) => a.batch.localeCompare(b.batch)),
    allocations: allocations.sort((a, b) => a.reference.localeCompare(b.reference)),
    legacy: legacy.sort((a, b) => a.reference.localeCompare(b.reference)),
    markers: markers.sort((a, b) => a.sourceKey.localeCompare(b.sourceKey)),
  };
}
const nonempty = (row: InventoryImport) =>
  row.balances.length +
  row.batches.length +
  row.allocations.length +
  row.legacy.length +
  row.markers.length;
export async function applyInventoryPlan(
  db: Database,
  plan: InventoryPlan,
  baseline?: InventoryPlan,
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
      const id = `phase7:inventory:${row.environment}`;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${id},0))`);
      const [checkpoint] = await tx
          .select()
          .from(s.migrationImports)
          .where(eq(s.migrationImports.id, id)),
        found = await target(tx, row.environment);
      if (checkpoint) {
        if (
          checkpoint.targetTable !== "inventory_balances" ||
          checkpoint.sourceHash !== hash(row) ||
          !same(found, row)
        )
          throw new ImportConflict();
        return "checkpointed" as const;
      }
      if (baseline || nonempty(found)) throw new ImportConflict();
      const paymentMode = row.environment === "local-preorder-test" ? "none" : row.environment;
      await tx
        .insert(s.environments)
        .values({ id: row.environment, paymentMode })
        .onConflictDoNothing();
      const [namespace] = await tx
        .select()
        .from(s.environments)
        .where(eq(s.environments.id, row.environment));
      if (namespace.paymentMode !== paymentMode) throw new ImportConflict();
      if (row.balances.length) await tx.insert(s.inventoryBalances).values(row.balances);
      if (row.batches.length) await tx.insert(s.preorderBatches).values(row.batches);
      if (row.allocations.length) await tx.insert(s.purchaseAllocations).values(row.allocations);
      if (row.legacy.length) await tx.insert(s.legacyStockReservations).values(row.legacy);
      if (row.markers.length) await tx.insert(s.inventorySourceMarkers).values(row.markers);
      await tx
        .insert(s.migrationImports)
        .values({
          id,
          sourceHash: hash(row),
          archiveChecksum: plan.archiveChecksum,
          targetTable: "inventory_balances",
          importedAt: new Date().toISOString(),
        });
      return "inserted" as const;
    });
    counts[result]++;
  }
  return counts;
}
export async function verifyInventoryPlan(db: Database, plan: InventoryPlan) {
  if (!valid(plan)) throw new ImportConflict();
  const mismatches: string[] = [];
  await db.transaction(async (tx) => {
    await tx.execute(sql`set transaction isolation level repeatable read read only`);
    for (const environment of ["live", "test", "local-preorder-test"] as const) {
      const found = await target(tx, environment),
        row = plan.records.find((v) => v.environment === environment);
      if (row ? !same(found, row) : nonempty(found)) mismatches.push(`inventory:${environment}`);
    }
  });
  return {
    valid: !mismatches.length,
    namespaces: plan.records.length,
    allocations: plan.records.reduce((n, row) => n + row.allocations.length, 0),
    batches: plan.records.reduce((n, row) => n + row.batches.length, 0),
    legacy: plan.records.reduce((n, row) => n + row.legacy.length, 0),
    markers: plan.records.reduce((n, row) => n + row.markers.length, 0),
    mismatches,
  };
}
