import { and, desc, eq, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { Coupon, CouponMetadata } from "../coupons";
import { AdminError, digest } from "../admin/store";
import { paymentObservationTime } from "./payment-observations";
import * as s from "./schema";
type Database = PgDatabase<PgQueryResultHKT, typeof s>;
type Row = typeof s.coupons.$inferSelect;
const dto = (row: Row): Coupon => {
  const value = {
    ...row.details,
    code: row.code,
    amount: row.amountMinor / 100,
    maxUses: row.maxUses,
    redeemed: row.redeemed,
    held: row.held,
    uses: row.uses,
    active: row.active,
    createdAt: row.details.createdAt || row.createdAt,
  };
  if (row.minHats === null) delete value.minHats;
  else value.minHats = row.minHats;
  return value;
};
export function couponDomain(db: Database, environment: "live" | "test", clock?: () => Date) {
  const identity = (id: string) =>
    and(eq(s.coupons.environment, environment), eq(s.coupons.id, id));
  const reservationWhere = (reference: string) =>
    and(
      eq(s.couponReservations.environment, environment),
      eq(s.couponReservations.referenceHash, digest(reference)),
    );
  const now = (tx: Database) =>
    clock ? Promise.resolve(clock().toISOString()) : paymentObservationTime(tx);
  const lockReference = (tx: Database, reference: string) =>
    tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`coupon:${environment}:${digest(reference)}`}, 0))`,
    );
  return {
    async create(coupon: Coupon) {
      return db.transaction(async (tx) => {
        await tx
          .insert(s.environments)
          .values({ id: environment, paymentMode: environment })
          .onConflictDoNothing();
        const [namespace] = await tx
          .select()
          .from(s.environments)
          .where(eq(s.environments.id, environment));
        if (namespace.paymentMode !== environment) throw new Error("Coupon namespace mismatch.");
        const rows = await tx
          .insert(s.coupons)
          .values({
            environment,
            id: digest(coupon.code),
            code: coupon.code,
            amountMinor: coupon.amount * 100,
            minHats: coupon.minHats ?? null,
            maxUses: coupon.maxUses,
            redeemed: coupon.redeemed,
            held: coupon.held,
            uses: coupon.uses,
            active: coupon.active,
            createdAt: coupon.createdAt,
            details: coupon,
          })
          .onConflictDoNothing()
          .returning();
        if (!rows.length) throw new AdminError("This coupon code already exists.", 409);
        return dto(rows[0]);
      });
    },
    async list() {
      return (
        await db
          .select()
          .from(s.coupons)
          .where(eq(s.coupons.environment, environment))
          .orderBy(desc(s.coupons.createdAt))
      )
        .map(dto)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
    async find(id: string) {
      const [row] = await db.select().from(s.coupons).where(identity(id));
      return row ? dto(row) : null;
    },
    async set(id: string, patch: { active: boolean } | { minHats: number }) {
      const rows = await db.update(s.coupons).set(patch).where(identity(id)).returning();
      if (!rows.length) throw new AdminError("Coupon not found.", 404);
    },
    async reserve(
      id: string,
      email: string,
      reference: string,
      hatCount: number,
    ): Promise<CouponMetadata> {
      return db.transaction(async (tx) => {
        await lockReference(tx, reference);
        const [coupon] = await tx.select().from(s.coupons).where(identity(id)).for("update");
        const invalid = () =>
          new AdminError("This coupon is invalid, inactive, or has no uses left.", 409);
        if (!coupon) throw invalid();
        if (hatCount < (coupon.minHats ?? 0))
          throw new AdminError("Your bag does not meet this coupon's minimum hat quantity.", 409);
        const [existing] = await tx
          .select()
          .from(s.couponReservations)
          .where(reservationWhere(reference));
        if (existing) {
          if (existing.couponId !== id || existing.email !== email || existing.state !== "held")
            throw invalid();
          return { kind: "coupon", id, amount: existing.amountMinor / 100 };
        }
        if (!coupon.active || coupon.held + coupon.redeemed >= coupon.maxUses) throw invalid();
        await tx.insert(s.couponReservations).values({
          environment,
          referenceHash: digest(reference),
          reference,
          couponId: id,
          email,
          amountMinor: coupon.amountMinor,
          state: "held",
          reservedAt: await now(tx),
        });
        await tx
          .update(s.coupons)
          .set({ held: coupon.held + 1 })
          .where(identity(id));
        return { kind: "coupon", id, amount: coupon.amountMinor / 100 };
      });
    },
    async commit(reference: string, metadata: CouponMetadata) {
      return db.transaction(async (tx) => {
        await lockReference(tx, reference);
        const [coupon] = await tx
          .select()
          .from(s.coupons)
          .where(identity(metadata.id))
          .for("update");
        const [reservation] = await tx
          .select()
          .from(s.couponReservations)
          .where(reservationWhere(reference));
        if (
          !coupon ||
          !reservation ||
          reservation.couponId !== metadata.id ||
          reservation.amountMinor !== metadata.amount * 100
        )
          return false;
        if (reservation.state === "paid") return true;
        if (reservation.state !== "held" || coupon.held < 1) return false;
        const inserted = await tx
          .insert(s.couponCustomers)
          .values({ environment, couponId: metadata.id, email: reservation.email })
          .onConflictDoNothing()
          .returning();
        await tx
          .update(s.coupons)
          .set({
            held: coupon.held - 1,
            redeemed: coupon.redeemed + 1,
            uses: coupon.uses + (inserted.length ? 1 : 0),
          })
          .where(identity(metadata.id));
        await tx
          .update(s.couponReservations)
          .set({ state: "paid", reference, paidAt: await now(tx) })
          .where(reservationWhere(reference));
        return true;
      });
    },
    async release(reference: string) {
      return db.transaction(async (tx) => {
        await lockReference(tx, reference);
        const [reservation] = await tx
          .select()
          .from(s.couponReservations)
          .where(reservationWhere(reference));
        if (!reservation || reservation.state !== "held") return;
        const [coupon] = await tx
          .select()
          .from(s.coupons)
          .where(identity(reservation.couponId))
          .for("update");
        if (!coupon || coupon.held < 1) throw new Error("Coupon counters require reconciliation.");
        await tx
          .update(s.coupons)
          .set({ held: coupon.held - 1 })
          .where(identity(coupon.id));
        await tx
          .update(s.couponReservations)
          .set({ state: "released", reference, releasedAt: await now(tx) })
          .where(reservationWhere(reference));
      });
    },
  };
}
