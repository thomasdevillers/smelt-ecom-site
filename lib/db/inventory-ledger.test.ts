import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import * as s from "./schema";
import { inventoryDomain } from "./inventory-ledger";
import {
  LEGACY_PREORDER_BATCH,
  PREORDER_BATCH,
  PREVIOUS_PREORDER_BATCH,
} from "../inventory/preorders";
import { eq } from "drizzle-orm";
const client = new PGlite({ extensions: { pg_trgm } }),
  db = drizzle(client, { schema: s });
let ms = Date.now();
const domain = inventoryDomain(db, "test", () => new Date(ms)),
  none = { green: 0, cream: 0 };
beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
}, 30000);
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  ms = Date.now();
  await client.exec("truncate environments cascade");
  await db.insert(s.environments).values([
    { id: "test", paymentMode: "test" },
    { id: "live", paymentMode: "live" },
    { id: "local-preorder-test", paymentMode: "none" },
  ]);
  await db.insert(s.inventoryBalances).values({ environment: "test", green: 1, cream: 0 });
  await db.insert(s.preorderBatches).values(
    [PREORDER_BATCH, LEGACY_PREORDER_BATCH].map((batch) => ({
      environment: "test",
      batch,
      green: 2,
      cream: 2,
      received: null,
    })),
  );
});
it("accepts one of eight stock reservations without overselling, and never seeds a missing namespace", async () => {
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      domain.reserve({ green: 1, cream: 0 }, `synthetic-${i}`, false, none),
    ),
  );
  expect(results.filter((row) => row.reserved)).toHaveLength(1);
  expect((await domain.balances()).stock.green).toBe(0);
  await expect(inventoryDomain(db, "live").balances()).rejects.toThrow("not_imported");
});
it("requires exact preorder consent ceilings rather than silently converting disappearing stock", async () => {
  expect(await domain.reserve({ green: 2, cream: 1 }, "no-consent", false, none)).toMatchObject({
    reserved: false,
  });
  expect(
    await domain.reserve({ green: 2, cream: 1 }, "consented", false, { green: 1, cream: 1 }),
  ).toEqual({ reserved: true, preorderGreen: 1, preorderCream: 1 });
  expect((await domain.balances()).stock).toMatchObject({ green: 0, cream: 0 });
  expect((await domain.balances()).quota).toMatchObject({ green: 1, cream: 1 });
  expect(
    await domain.reserve({ green: 2, cream: 1 }, "consented", false, { green: 2, cream: 1 }),
  ).toMatchObject({ reserved: false });
});
it("keeps preorder-only promises even if current stock is available", async () => {
  expect(
    await domain.reserve({ green: 1, cream: 0 }, "preorder", true, { green: 1, cream: 0 }),
  ).toMatchObject({ reserved: true, preorderGreen: 1 });
  expect((await domain.balances()).stock.green).toBe(1);
});
it("commits once and refuses paid release, quantity mismatch or reuse of a released reference", async () => {
  await domain.reserve({ green: 1, cream: 0 }, "paid", false, none);
  expect(await domain.commit("paid", { green: 2, cream: 0 })).toBe(false);
  expect(await domain.commit("paid", { green: 1, cream: 0 })).toBe(true);
  expect(await domain.commit("paid", { green: 1, cream: 0 })).toBe(true);
  expect(await domain.release("paid", "released")).toBe(false);
  expect((await domain.balances()).stock.green).toBe(0);
});
it("requires a provider-reviewed original cutoff and reacquires expired allocations without increasing the preorder promise", async () => {
  await domain.reserve({ green: 2, cream: 0 }, "late", false, { green: 1, cream: 0 });
  const createdAt = (await domain.allocation("late"))!.createdAt;
  expect(await domain.release("late", "expired", new Date(ms - 1).toISOString())).toBe(false);
  expect(await domain.release("late", "expired", createdAt, createdAt)).toBe(true);
  await domain.reserve({ green: 1, cream: 0 }, "new-buyer", false, none);
  expect(await domain.commit("late", { green: 2, cream: 0 })).toBe(false);
  expect((await domain.allocation("late"))!.status).toBe("expired");
  await domain.release("new-buyer", "released");
  expect(await domain.commit("late", { green: 2, cream: 0 })).toBe(true);
});
it("allocates returned stock to paid waiting orders before another checkout, preserving the original promise", async () => {
  await domain.reserve({ green: 1, cream: 0 }, "held-stock", false, none);
  await domain.reserve({ green: 1, cream: 0 }, "paid-waiting", false, { green: 1, cream: 0 });
  await domain.commit("paid-waiting", { green: 1, cream: 0 });
  await domain.release("held-stock", "released");
  expect(await domain.allocation("paid-waiting")).toMatchObject({
    preorderGreen: 0,
    originalPreorderGreen: 1,
    status: "paid",
  });
  expect((await domain.balances()).stock.green).toBe(0);
  expect(await domain.reserve({ green: 1, cream: 0 }, "new-buyer", false, none)).toMatchObject({
    reserved: false,
  });
});
it("keeps legacy and current batches separate during reallocation and receipt", async () => {
  await db.insert(s.purchaseAllocations).values({
    environment: "test",
    reference: "legacy-paid",
    payload: {
      green: 1,
      cream: 0,
      preorderGreen: 1,
      preorderCream: 0,
      status: "paid",
      createdAt: new Date(ms).toISOString(),
    },
  });
  await domain.reallocate(PREORDER_BATCH);
  expect((await domain.allocation("legacy-paid"))!.preorderGreen).toBe(1);
  await domain.reallocate(LEGACY_PREORDER_BATCH);
  expect((await domain.allocation("legacy-paid"))!.preorderGreen).toBe(0);
  expect((await domain.balances(LEGACY_PREORDER_BATCH)).quota.green).toBe(3);
  expect((await domain.balances(PREORDER_BATCH)).quota.green).toBe(2);
});
it("receives a batch exactly once and covers unresolved holds before exposing spare stock", async () => {
  await domain.reserve({ green: 1, cream: 1 }, "promise", true, { green: 1, cream: 1 });
  await expect(domain.receive(0, 1)).rejects.toThrow("does not cover");
  expect((await domain.balances()).quota.received).toBeNull();
  expect(await domain.receive(2, 2)).toBe(true);
  expect(await domain.receive(100, 100)).toBe(false);
  expect((await domain.balances()).stock).toMatchObject({ green: 2, cream: 1 });
  expect((await domain.balances()).quota).toMatchObject({
    green: 0,
    cream: 0,
    received: new Date(ms).toISOString(),
  });
  await domain.release("promise", "released");
  expect((await domain.balances()).stock).toMatchObject({ green: 3, cream: 2 });
});
it("reacquires a late expired promise from real stock after the batch is received", async () => {
  await domain.reserve({ green: 1, cream: 1 }, "late", true, { green: 1, cream: 1 });
  await domain.release("late", "expired", new Date(ms).toISOString());
  await domain.receive(2, 2);
  expect(await domain.commit("late", { green: 1, cream: 1 })).toBe(true);
  expect((await domain.balances()).stock).toMatchObject({ green: 2, cream: 1 });
});
it("preserves unknown historical stock-commit quantities and permanent terminal identities", async () => {
  await db
    .insert(s.legacyStockReservations)
    .values({ environment: "test", reference: "historic", state: "paid" });
  expect(await domain.legacyCommit("historic", { green: 99, cream: 99 })).toBe(true);
  expect(await domain.legacyRelease("historic")).toBe(false);
  const row = (await db.select().from(s.legacyStockReservations))[0];
  expect(row).toMatchObject({ green: null, cream: null, sourceValue: null, dueAt: null });
  expect(await domain.legacyReserve({ green: 1, cream: 0 }, "new")).toMatchObject({
    reserved: true,
  });
  expect(await domain.legacyRelease("new")).toBe(true);
  expect(await domain.legacyRelease("new")).toBe(false);
  expect(await domain.legacyReserve({ green: 1, cream: 0 }, "new")).toMatchObject({
    reserved: false,
  });
});
it("does not automatically expire the isolated old local-preorder-test hold", async () => {
  await db.insert(s.purchaseAllocations).values({
    environment: "local-preorder-test",
    reference: "old-local",
    payload: {
      green: 1,
      cream: 0,
      preorderGreen: 1,
      preorderCream: 0,
      status: "held",
      createdAt: "2026-10-01T00:00:00.000Z",
    },
  });
  expect(await domain.allocation("old-local")).toBeNull();
  expect((await inventoryDomain(db, "local-preorder-test").allocation("old-local"))?.status).toBe(
    "held",
  );
});
it("fails closed for a namespace without December capacity while preserving its historical operations", async () => {
  await db.delete(s.preorderBatches).where(eq(s.preorderBatches.batch, PREORDER_BATCH));
  await db.insert(s.preorderBatches).values({
    environment: "test",
    batch: PREVIOUS_PREORDER_BATCH,
    green: 2,
    cream: 1,
    received: null,
  });
  await domain.reserve(
    { green: 1, cream: 0 },
    "november-hold",
    true,
    { green: 1, cream: 0 },
    PREVIOUS_PREORDER_BATCH,
  );
  await expect(domain.balances()).rejects.toThrow("not_imported");
  await expect(
    domain.reserve({ green: 1, cream: 0 }, "december-hold", true, { green: 1, cream: 0 }),
  ).rejects.toThrow("not_imported");
  expect(await domain.allocation("december-hold")).toBeNull();
  expect(await domain.commit("november-hold", { green: 1, cream: 0 })).toBe(true);
  expect(await domain.receive(1, 0, PREVIOUS_PREORDER_BATCH)).toBe(true);
  expect((await domain.balances(PREVIOUS_PREORDER_BATCH)).stock.green).toBe(1);
  expect((await db.select().from(s.preorderBatches)).map((row) => row.batch)).not.toContain(
    PREORDER_BATCH,
  );
});
