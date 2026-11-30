import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import * as s from "../../lib/db/schema";
import {
  PREORDER_BATCH,
  LEGACY_PREORDER_BATCH,
  PREVIOUS_PREORDER_BATCH,
} from "../../lib/inventory/preorders";
import { inventoryDomain } from "../../lib/db/inventory-ledger";
import { planInventory } from "./inventory-plan";
import { applyInventoryPlan, verifyInventoryPlan } from "./inventory-write";
import type { Snapshot } from "./baseline";
const client = new PGlite({ extensions: { pg_trgm } }),
  db = drizzle(client, { schema: s }),
  at = "2026-11-29T17:00:00.000Z";
beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
}, 30000);
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  await client.exec("truncate environments cascade; truncate migration_imports");
});
function source(environment = "live") {
  const row = (key: string, type: string, logical: unknown): Snapshot =>
    ({ key, type, logical, observedAt: at, expiresAt: null, unstable: false }) as Snapshot;
  return [
    row(`smelt:inventory:v1:${environment}:available`, "hash", [
      ["cream", "0"],
      ["green", "0"],
    ]),
    ...[PREORDER_BATCH, LEGACY_PREORDER_BATCH].map((batch) =>
      row(`smelt:preorders:v1:${environment}:capacity:${batch}`, "hash", [
        ["cream", "0"],
        ["green", "0"],
      ]),
    ),
    row(`smelt:preorders:v1:${environment}:orders`, "hash", [
      [
        "synthetic-stock-only",
        JSON.stringify({
          green: 1,
          cream: 0,
          status: "paid",
          createdAt: "2026-10-01T00:00:00.000Z",
        }),
      ],
      [
        "synthetic-preorder",
        JSON.stringify({
          green: 2,
          cream: 1,
          status: "paid",
          createdAt: "2026-10-02T00:00:00.000Z",
          preorderGreen: 1,
          preorderCream: 1,
          originalPreorderGreen: 2,
          originalPreorderCream: 1,
          batch: PREORDER_BATCH,
          preorderOnly: true,
        }),
      ],
    ]),
    row(
      `smelt:preorders:v1:${environment}:received:${LEGACY_PREORDER_BATCH}`,
      "string",
      "2026-10-25T00:00:00.000Z",
    ),
    row(`smelt:inventory:v1:${environment}:committed`, "set", [["synthetic-old-commit", true]]),
    row(`smelt:inventory:v1:${environment}:correction:synthetic`, "string", {
      at,
      cream: -1,
      reason: "Preserved evidence, not replayed",
    }),
  ];
}
it("imports zero balances and original stock-only shapes without seeding defaults or inventing quantities", async () => {
  const plan = planInventory(source(), "synthetic-source");
  expect(plan.rejected).toEqual([]);
  expect(await applyInventoryPlan(db, plan)).toEqual({
    inserted: 1,
    checkpointed: 0,
    reconciled: 0,
  });
  expect(await applyInventoryPlan(db, plan)).toEqual({
    inserted: 0,
    checkpointed: 1,
    reconciled: 0,
  });
  expect(await verifyInventoryPlan(db, plan)).toMatchObject({
    valid: true,
    allocations: 2,
    batches: 2,
    legacy: 1,
    markers: 1,
  });
  expect((await inventoryDomain(db, "live").balances()).stock).toMatchObject({
    green: 0,
    cream: 0,
  });
  expect(await inventoryDomain(db, "live").allocation("synthetic-stock-only")).toEqual({
    green: 1,
    cream: 0,
    status: "paid",
    createdAt: "2026-10-01T00:00:00.000Z",
  });
  expect((await db.select().from(s.legacyStockReservations))[0]).toMatchObject({
    state: "paid",
    green: null,
    cream: null,
    dueAt: null,
  });
});
it("keeps local-preorder-test separate without assigning payment ownership or expiring its old hold", async () => {
  const rows = source("local-preorder-test");
  const allocations = rows.find((row) => row.key.endsWith(":orders"))!.logical as [
    string,
    string,
  ][];
  const hold = JSON.parse(allocations[0][1]);
  hold.status = "held";
  allocations[0][1] = JSON.stringify(hold);
  const plan = planInventory(rows, "local");
  expect(plan.rejected).toEqual([]);
  await applyInventoryPlan(db, plan);
  expect((await db.select().from(s.environments))[0]).toEqual({
    id: "local-preorder-test",
    paymentMode: "none",
  });
  expect(
    (await inventoryDomain(db, "local-preorder-test").allocation("synthetic-stock-only"))!.status,
  ).toBe("held");
  expect(await inventoryDomain(db, "live").allocation("synthetic-stock-only")).toBeNull();
});
it("rejects missing balances, invalid quantities, unknown ownership and unreviewed batches", () => {
  expect(
    planInventory(
      source().filter((row) => !row.key.endsWith(":available")),
      "missing",
    ).rejected.length,
  ).toBeGreaterThan(0);
  expect(planInventory(source("ambiguous"), "unknown").rejected.length).toBeGreaterThan(0);
  const rows = source();
  rows[0].logical = [
    ["green", "-1"],
    ["cream", "0"],
  ];
  expect(planInventory(rows, "negative").rejected.length).toBeGreaterThan(0);
  rows[0].unstable = true;
  expect(planInventory(rows, "unstable").rejected.length).toBeGreaterThan(0);
});
it("does not turn historical correction markers into new stock adjustments", async () => {
  const plan = planInventory(source(), "marker");
  await applyInventoryPlan(db, plan);
  expect((await db.select().from(s.inventoryBalances))[0]).toMatchObject({ green: 0, cream: 0 });
  expect((await db.select().from(s.inventorySourceMarkers))[0].payload).toEqual({
    at,
    cream: -1,
    reason: "Preserved evidence, not replayed",
  });
});
it("detects target changes behind matching checkpoints and refuses terminal resets or source balance drift", async () => {
  const input = source(),
    plan = planInventory(input, "baseline");
  await applyInventoryPlan(db, plan);
  const next = planInventory(input, "fresh", plan);
  expect(await applyInventoryPlan(db, next, plan)).toEqual({
    inserted: 0,
    checkpointed: 1,
    reconciled: 0,
  });
  await db.update(s.inventoryBalances).set({ green: 1 });
  expect((await verifyInventoryPlan(db, plan)).valid).toBe(false);
  await expect(applyInventoryPlan(db, plan)).rejects.toThrow();
  input[0].logical = [
    ["cream", "0"],
    ["green", "1"],
  ];
  expect(
    planInventory(input, "drift", plan).rejected.some(
      (row) => row.reason === "financial-source-drift-needs-review",
    ),
  ).toBe(true);
});
it("preserves an older namespace without inventing December capacity or promoting its ownership", async () => {
  const rows = source("local-preorder-test").map((row) => ({
    ...row,
    key: row.key.replace(PREORDER_BATCH, PREVIOUS_PREORDER_BATCH),
    logical: row.key.endsWith(":orders")
      ? (row.logical as [string, string][]).map(([reference, payload]) => [
          reference,
          payload.replace(PREORDER_BATCH, PREVIOUS_PREORDER_BATCH),
        ])
      : row.logical,
  }));
  const plan = planInventory(rows, "older-local");
  expect(plan.rejected).toEqual([]);
  await applyInventoryPlan(db, plan);
  expect(await verifyInventoryPlan(db, plan)).toMatchObject({ valid: true, batches: 2 });
  expect((await db.select().from(s.environments))[0]).toEqual({
    id: "local-preorder-test",
    paymentMode: "none",
  });
  await expect(inventoryDomain(db, "local-preorder-test").balances()).rejects.toThrow(
    "not_imported",
  );
  expect(
    (await inventoryDomain(db, "local-preorder-test").balances(PREVIOUS_PREORDER_BATCH)).quota
      .green,
  ).toBe(0);
});
