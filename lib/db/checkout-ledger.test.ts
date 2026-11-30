import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import * as s from "./schema";
import { checkoutLedger } from "./checkout-ledger";
import { inventoryDomain } from "./inventory-ledger";
import { couponDomain } from "./coupons";
import { voucherDomain } from "./vouchers";
import { createAbandonedCartVoucher } from "../vouchers";
import { PREORDER_BATCH, LEGACY_PREORDER_BATCH } from "../inventory/preorders";
import { digest } from "../admin/store";
const client = new PGlite({ extensions: { pg_trgm } }),
  db = drizzle(client, { schema: s });
let ms = Date.now();
const cart = { green: 1, cream: 0 },
  none = { green: 0, cream: 0 },
  email = "synthetic@example.invalid",
  ledger = checkoutLedger(db, "test", () => new Date(ms)),
  inventory = inventoryDomain(db, "test", () => new Date(ms)),
  coupons = couponDomain(db, "test", () => new Date(ms)),
  vouchers = voucherDomain(db, "test", () => new Date(ms));
beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
}, 30000);
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  ms = Date.now();
  await client.exec("truncate environments cascade");
  await db.insert(s.environments).values({ id: "test", paymentMode: "test" });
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
  await coupons.create({
    code: "SYNTHETIC",
    amount: 50,
    maxUses: 1,
    uses: 0,
    held: 0,
    redeemed: 0,
    active: true,
    createdAt: new Date(ms).toISOString(),
    minHats: 1,
  });
});
const reserve = (reference: string, code = "SYNTHETIC", total = true) =>
  ledger.reserve(cart, reference, false, none, { code, email }, () => total);
it("rolls back a stock hold and allocation if coupon reservation is rejected", async () => {
  await expect(reserve("smeltp-rejected", "MISSING")).rejects.toThrow();
  expect((await inventory.balances()).stock.green).toBe(1);
  expect(await inventory.allocation("smeltp-rejected")).toBeNull();
  expect(await db.select().from(s.couponReservations)).toEqual([]);
});
it("rolls back both stock and coupon holds if final total is invalid", async () => {
  await expect(reserve("smeltp-invalid", "SYNTHETIC", false)).rejects.toThrow("total");
  expect((await inventory.balances()).stock.green).toBe(1);
  expect((await coupons.find(digest("SYNTHETIC")))!.held).toBe(0);
  expect(await db.select().from(s.couponReservations)).toEqual([]);
  expect(await inventory.allocation("smeltp-invalid")).toBeNull();
});
it("reserves and commits a coupon and stock together, then ignores duplicate paid commits/releases", async () => {
  const reserved = await reserve("smeltp-paid");
  expect(reserved).toMatchObject({ reserved: true, voucher: { kind: "coupon", amount: 50 } });
  expect(await ledger.commit("smeltp-paid", cart, reserved.voucher, true)).toBe(true);
  expect(await ledger.commit("smeltp-paid", cart, reserved.voucher, true)).toBe(true);
  expect(await ledger.release("smeltp-paid", reserved.voucher)).toBe(false);
  expect(await coupons.find(digest("SYNTHETIC"))).toMatchObject({ held: 0, redeemed: 1, uses: 1 });
  expect((await inventory.allocation("smeltp-paid"))!.status).toBe("paid");
});
it("rolls back a stock paid transition when its discount metadata does not reconcile", async () => {
  const reserved = await reserve("smeltp-wrong");
  expect(await ledger.commit("smeltp-wrong", cart, { ...reserved.voucher, amount: 51 }, true)).toBe(
    false,
  );
  expect((await inventory.allocation("smeltp-wrong"))!.status).toBe("held");
  expect(await coupons.find(digest("SYNTHETIC"))).toMatchObject({ held: 1, redeemed: 0 });
});
it("does not commit stock while silently leaving an existing discount hold unresolved", async () => {
  await reserve("smeltp-missing-metadata");
  expect(await ledger.commit("smeltp-missing-metadata", cart, undefined, true)).toBe(false);
  expect((await inventory.allocation("smeltp-missing-metadata"))!.status).toBe("held");
  expect(await coupons.find(digest("SYNTHETIC"))).toMatchObject({ held: 1, redeemed: 0 });
});
it("rolls back stock release if supplied discount identity or amount is wrong", async () => {
  const reserved = await reserve("smeltp-wrong-release");
  await expect(
    ledger.release("smeltp-wrong-release", { ...reserved.voucher, amount: 51 }),
  ).rejects.toThrow("reconciliation");
  expect((await inventory.allocation("smeltp-wrong-release"))!.status).toBe("held");
  expect((await inventory.balances()).stock.green).toBe(0);
  expect(await coupons.find(digest("SYNTHETIC"))).toMatchObject({ held: 1, redeemed: 0 });
});
it("retains a stock hold if its imported voucher outcome is unknown rather than inferring release", async () => {
  const reference = "smeltp-unknown";
  await ledger.reserve(cart, reference, false, none, undefined, () => true);
  await db
    .insert(s.voucherReservations)
    .values({
      environment: "test",
      referenceHash: digest(reference),
      voucherId: digest("synthetic-missing-voucher"),
      state: "unknown",
      sourceValue: digest("synthetic-missing-voucher"),
    });
  await expect(ledger.release(reference)).rejects.toThrow("reconciliation");
  expect((await inventory.allocation(reference))!.status).toBe("held");
  expect((await inventory.balances()).stock.green).toBe(0);
});
it("refuses a checkout reference already used by the other financial ledger", async () => {
  await db
    .insert(s.voucherReservations)
    .values({
      environment: "test",
      referenceHash: digest("smeltp-reused"),
      voucherId: digest("synthetic-old-voucher"),
      state: "released",
    });
  await expect(reserve("smeltp-reused")).rejects.toThrow("already");
  expect(await inventory.allocation("smeltp-reused")).toBeNull();
  expect((await inventory.balances()).stock.green).toBe(1);
});
it("does not spend a coupon when an expired allocation cannot reacquire its original stock", async () => {
  const reserved = await reserve("smeltp-late");
  await inventory.release("smeltp-late", "expired", new Date(ms).toISOString());
  await inventory.reserve(cart, "smeltp-new-buyer", false, none);
  expect(await ledger.commit("smeltp-late", cart, reserved.voucher, true)).toBe(false);
  expect(await coupons.find(digest("SYNTHETIC"))).toMatchObject({ held: 1, redeemed: 0 });
});
it("releases stock and coupon atomically for a definitively rejected initialization", async () => {
  const reserved = await reserve("smeltp-release");
  expect(await ledger.release("smeltp-release", reserved.voucher)).toBe(true);
  expect(await ledger.release("smeltp-release", reserved.voucher)).toBe(false);
  expect((await inventory.balances()).stock.green).toBe(1);
  expect(await coupons.find(digest("SYNTHETIC"))).toMatchObject({ held: 0, redeemed: 0 });
});
it("rolls back stock release when discount release fails instead of stranding half a financial operation", async () => {
  const reserved = await reserve("smeltp-release-failure");
  // A contradictory counter simulates a database integrity/reconciliation error.
  await db.update(s.coupons).set({ held: 0 });
  await expect(ledger.release("smeltp-release-failure", reserved.voucher)).rejects.toThrow(
    "reconciliation",
  );
  expect((await inventory.allocation("smeltp-release-failure"))!.status).toBe("held");
  expect((await inventory.balances()).stock.green).toBe(0);
});
it("commits and releases a single-use voucher in the same stock transaction", async () => {
  const voucher = createAbandonedCartVoucher(email, "synthetic-campaign", new Date(ms));
  await db.insert(s.voucherBodies).values({
    environment: "test",
    id: voucher.id,
    amountMinor: 5000,
    payload: voucher.record,
    physicalExpiresAt: voucher.expiresAt,
  });
  const reserved = await reserve("smeltp-voucher", voucher.code);
  expect(await ledger.commit("smeltp-voucher", cart, reserved.voucher, true)).toBe(true);
  expect(await ledger.commit("smeltp-voucher", cart, reserved.voucher, true)).toBe(true);
  expect(await vouchers.find(voucher.id)).toMatchObject({ redeemedBy: "smeltp-voucher" });
  expect(await ledger.release("smeltp-voucher", reserved.voucher)).toBe(false);
});
it("expires only reviewed due holds and finds their discount reservation without provider metadata", async () => {
  await reserve("smeltp-expired");
  ms += 3600001;
  expect(
    await ledger.release(
      "smeltp-expired",
      undefined,
      new Date(ms - 3600000).toISOString(),
      new Date(ms).toISOString(),
    ),
  ).toBe(true);
  expect(await coupons.find(digest("SYNTHETIC"))).toMatchObject({ held: 0, redeemed: 0 });
  expect((await inventory.allocation("smeltp-expired"))!.status).toBe("expired");
});
