import { and, eq, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as s from "./schema";
import type { CartState } from "../cartReducer";
import type { InventoryScope, PurchaseAllocation } from "../inventory/allocationTypes";
import { LEGACY_PREORDER_BATCH, PREORDER_BATCH } from "../inventory/preorders";
import { AdminError } from "../admin/store";
import { paymentObservationTime } from "./payment-observations";
type Database = PgDatabase<PgQueryResultHKT, typeof s>;
export function inventoryDomain(db: Database, environment: InventoryScope, clock?: () => Date) {
  const stockWhere = eq(s.inventoryBalances.environment, environment);
  const batchWhere = (batch: string) =>
    and(eq(s.preorderBatches.environment, environment), eq(s.preorderBatches.batch, batch));
  const allocationWhere = (reference: string) =>
    and(
      eq(s.purchaseAllocations.environment, environment),
      eq(s.purchaseAllocations.reference, reference),
    );
  const legacyWhere = (reference: string) =>
    and(
      eq(s.legacyStockReservations.environment, environment),
      eq(s.legacyStockReservations.reference, reference),
    );
  const now = (tx: Database) =>
    clock ? Promise.resolve(clock().toISOString()) : paymentObservationTime(tx);
  // Stock and both batches share one namespace lock. Every mutation, including
  // payment replay, receipt and paid-priority reallocation, uses this order.
  const lock = (tx: Database) =>
    tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`inventory/${environment}`},0))`,
    );
  const validCart = (cart: CartState) =>
    [cart.green, cart.cream].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 99) &&
    cart.green + cart.cream > 0;
  async function balances(tx: Database, batch: string) {
    const [stock] = await tx.select().from(s.inventoryBalances).where(stockWhere),
      [quota] = await tx.select().from(s.preorderBatches).where(batchWhere(batch));
    if (!stock || !quota) throw Error("inventory_namespace_not_imported");
    return { stock, quota };
  }
  async function saveBalances(
    tx: Database,
    stock: typeof s.inventoryBalances.$inferSelect,
    quota: typeof s.preorderBatches.$inferSelect,
  ) {
    await tx
      .update(s.inventoryBalances)
      .set({ green: stock.green, cream: stock.cream })
      .where(stockWhere);
    await tx
      .update(s.preorderBatches)
      .set({ green: quota.green, cream: quota.cream, received: quota.received })
      .where(batchWhere(quota.batch));
  }
  async function saveAllocation(tx: Database, reference: string, payload: PurchaseAllocation) {
    await tx.update(s.purchaseAllocations).set({ payload }).where(allocationWhere(reference));
  }
  async function reallocate(tx: Database, batch: string) {
    const { stock, quota } = await balances(tx, batch);
    if (quota.received !== null) return 0;
    const allocations = (
      await tx
        .select()
        .from(s.purchaseAllocations)
        .where(eq(s.purchaseAllocations.environment, environment))
    )
      .filter(
        (row) =>
          (row.payload.batch ?? LEGACY_PREORDER_BATCH) === batch &&
          row.payload.status === "paid" &&
          (!row.payload.preorderOnly || row.payload.batch === PREORDER_BATCH) &&
          (row.payload.preorderGreen ?? 0) + (row.payload.preorderCream ?? 0) > 0,
      )
      .sort(
        (a, b) =>
          a.payload.createdAt.localeCompare(b.payload.createdAt) ||
          a.reference.localeCompare(b.reference),
      );
    let moved = 0;
    for (const { reference, payload: d } of allocations) {
      const pg = d.preorderGreen ?? 0,
        pc = d.preorderCream ?? 0,
        green = Math.min(pg, stock.green),
        cream = Math.min(pc, stock.cream);
      if (green + cream === 0) continue;
      const payload = {
        ...d,
        originalPreorderGreen: d.originalPreorderGreen ?? pg,
        originalPreorderCream: d.originalPreorderCream ?? pc,
        preorderGreen: pg - green,
        preorderCream: pc - cream,
      };
      stock.green -= green;
      stock.cream -= cream;
      quota.green += green;
      quota.cream += cream;
      moved += green + cream;
      await saveAllocation(tx, reference, payload);
    }
    await saveBalances(tx, stock, quota);
    return moved;
  }
  return {
    async balances(batch = PREORDER_BATCH) {
      return balances(db, batch);
    },
    async allocation(reference: string) {
      const [row] = await db.select().from(s.purchaseAllocations).where(allocationWhere(reference));
      return row?.payload ?? null;
    },
    async allocations() {
      return await db
        .select()
        .from(s.purchaseAllocations)
        .where(eq(s.purchaseAllocations.environment, environment));
    },
    async reserve(
      cart: CartState,
      reference: string,
      preorderOnly: boolean,
      consent: CartState,
      batch = PREORDER_BATCH,
    ) {
      if (
        !validCart(cart) ||
        !reference ||
        ![consent.green, consent.cream].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 99)
      )
        throw Error("invalid_inventory_reservation");
      return db.transaction(async (tx) => {
        await lock(tx);
        await reallocate(tx, batch);
        const [old] = await tx
          .select()
          .from(s.purchaseAllocations)
          .where(allocationWhere(reference));
        if (old) return { reserved: false, preorderGreen: 0, preorderCream: 0 };
        const { stock, quota } = await balances(tx, batch),
          preorderGreen = Math.max(0, cart.green - (preorderOnly ? 0 : stock.green)),
          preorderCream = Math.max(0, cart.cream - (preorderOnly ? 0 : stock.cream));
        if (
          preorderGreen > consent.green ||
          preorderCream > consent.cream ||
          preorderGreen > quota.green ||
          preorderCream > quota.cream
        )
          return { reserved: false, preorderGreen: 0, preorderCream: 0 };
        stock.green -= cart.green - preorderGreen;
        stock.cream -= cart.cream - preorderCream;
        quota.green -= preorderGreen;
        quota.cream -= preorderCream;
        await saveBalances(tx, stock, quota);
        await tx
          .insert(s.purchaseAllocations)
          .values({
            environment,
            reference,
            payload: {
              ...cart,
              preorderGreen,
              preorderCream,
              status: "held",
              createdAt: await now(tx),
              preorderOnly,
              batch,
            },
          });
        return { reserved: true, preorderGreen, preorderCream };
      });
    },
    async commit(reference: string, cart: CartState) {
      return db.transaction(async (tx) => {
        await lock(tx);
        const [row] = await tx
            .select()
            .from(s.purchaseAllocations)
            .where(allocationWhere(reference)),
          d = row?.payload;
        if (!d || d.green !== cart.green || d.cream !== cart.cream) return false;
        const batch = d.batch ?? LEGACY_PREORDER_BATCH;
        if (d.status === "paid") {
          await reallocate(tx, batch);
          return true;
        }
        if (d.status !== "held" && d.status !== "expired") return false;
        if (d.status === "expired") {
          const { stock, quota } = await balances(tx, batch),
            pg = quota.received !== null ? 0 : (d.preorderGreen ?? 0),
            pc = quota.received !== null ? 0 : (d.preorderCream ?? 0),
            green = d.green - pg,
            cream = d.cream - pc;
          if (stock.green < green || stock.cream < cream || quota.green < pg || quota.cream < pc)
            return false;
          stock.green -= green;
          stock.cream -= cream;
          quota.green -= pg;
          quota.cream -= pc;
          await saveBalances(tx, stock, quota);
        }
        await saveAllocation(tx, reference, { ...d, status: "paid" });
        await reallocate(tx, batch);
        return true;
      });
    },
    async release(
      reference: string,
      status: "released" | "expired",
      cutoff?: string,
      releasedAt?: string,
    ) {
      return db.transaction(async (tx) => {
        await lock(tx);
        const [row] = await tx
            .select()
            .from(s.purchaseAllocations)
            .where(allocationWhere(reference)),
          d = row?.payload;
        if (
          !d ||
          d.status !== "held" ||
          (status === "expired" && (!cutoff || d.createdAt > cutoff))
        )
          return false;
        const batch = d.batch ?? LEGACY_PREORDER_BATCH,
          { stock, quota } = await balances(tx, batch);
        if (quota.received !== null) {
          stock.green += d.green;
          stock.cream += d.cream;
        } else {
          stock.green += d.green - (d.preorderGreen ?? 0);
          stock.cream += d.cream - (d.preorderCream ?? 0);
          quota.green += d.preorderGreen ?? 0;
          quota.cream += d.preorderCream ?? 0;
        }
        await saveBalances(tx, stock, quota);
        await saveAllocation(tx, reference, {
          ...d,
          status,
          ...(releasedAt ? { releasedAt } : {}),
        });
        await reallocate(tx, batch);
        return true;
      });
    },
    async receive(green: number, cream: number, batch = PREORDER_BATCH) {
      if (![green, cream].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 10000))
        throw new AdminError("Enter the actual received quantity for each colour.");
      return db.transaction(async (tx) => {
        await lock(tx);
        const { stock, quota } = await balances(tx, batch);
        if (quota.received !== null) return false;
        const allocations = await tx
          .select()
          .from(s.purchaseAllocations)
          .where(eq(s.purchaseAllocations.environment, environment));
        let promisedGreen = 0,
          promisedCream = 0;
        for (const { payload: d } of allocations)
          if ((d.batch ?? LEGACY_PREORDER_BATCH) === batch && ["held", "paid"].includes(d.status)) {
            promisedGreen += d.preorderGreen ?? 0;
            promisedCream += d.preorderCream ?? 0;
          }
        if (promisedGreen > green || promisedCream > cream)
          throw new AdminError(
            "The received batch does not cover existing pre-orders and payment holds. Review the shortfall before releasing stock.",
            409,
          );
        stock.green += green - promisedGreen;
        stock.cream += cream - promisedCream;
        quota.green = 0;
        quota.cream = 0;
        quota.received = await now(tx);
        await saveBalances(tx, stock, quota);
        return true;
      });
    },
    async reallocate(batch = PREORDER_BATCH) {
      return db.transaction(async (tx) => {
        await lock(tx);
        return reallocate(tx, batch);
      });
    },
    async legacyReserve(cart: CartState, reference: string) {
      if (!validCart(cart) || !reference) throw Error("invalid_legacy_stock_reservation");
      return db.transaction(async (tx) => {
        await lock(tx);
        const [stock] = await tx.select().from(s.inventoryBalances).where(stockWhere),
          [old] = await tx.select().from(s.legacyStockReservations).where(legacyWhere(reference));
        if (!stock) throw Error("inventory_namespace_not_imported");
        if (old)
          return {
            reserved: old.state === "held" && old.green === cart.green && old.cream === cart.cream,
            stock: { green: stock.green, cream: stock.cream },
          };
        if (cart.green > stock.green || cart.cream > stock.cream)
          return { reserved: false, stock: { green: stock.green, cream: stock.cream } };
        stock.green -= cart.green;
        stock.cream -= cart.cream;
        await tx
          .update(s.inventoryBalances)
          .set({ green: stock.green, cream: stock.cream })
          .where(stockWhere);
        await tx
          .insert(s.legacyStockReservations)
          .values({
            environment,
            reference,
            state: "held",
            green: cart.green,
            cream: cart.cream,
            sourceValue: `${cart.green}:${cart.cream}`,
            dueAt: new Date(Date.parse(await now(tx)) + 3600000).toISOString(),
          });
        return { reserved: true, stock: { green: stock.green, cream: stock.cream } };
      });
    },
    async legacyCommit(reference: string, cart: CartState) {
      return db.transaction(async (tx) => {
        await lock(tx);
        const [row] = await tx
          .select()
          .from(s.legacyStockReservations)
          .where(legacyWhere(reference));
        if (row?.state === "paid") return true;
        if (!row || row.state !== "held" || row.green !== cart.green || row.cream !== cart.cream)
          return false;
        await tx
          .update(s.legacyStockReservations)
          .set({ state: "paid", dueAt: null })
          .where(legacyWhere(reference));
        return true;
      });
    },
    async legacyRelease(reference: string) {
      return db.transaction(async (tx) => {
        await lock(tx);
        const [row] = await tx
          .select()
          .from(s.legacyStockReservations)
          .where(legacyWhere(reference));
        if (!row || row.state !== "held") return false;
        await tx
          .update(s.inventoryBalances)
          .set({
            green: sql`${s.inventoryBalances.green} + ${row.green!}`,
            cream: sql`${s.inventoryBalances.cream} + ${row.cream!}`,
          })
          .where(stockWhere);
        await tx
          .update(s.legacyStockReservations)
          .set({ state: "released", dueAt: null })
          .where(legacyWhere(reference));
        return true;
      });
    },
  };
}
