import { and, asc, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as s from "./schema";
import { AdminError, digest } from "../admin/store";
import { paymentObservationTime } from "./payment-observations";
type Database = PgDatabase<PgQueryResultHKT, typeof s>;
export function voucherDomain(db: Database, environment: "live" | "test", clock?: () => Date) {
  const now = (tx: Database) =>
    clock ? Promise.resolve(clock().toISOString()) : paymentObservationTime(tx);
  const bodyWhere = (id: string) =>
    and(eq(s.voucherBodies.environment, environment), eq(s.voucherBodies.id, id));
  const reservationWhere = (hash: string) =>
    and(
      eq(s.voucherReservations.environment, environment),
      eq(s.voucherReservations.referenceHash, hash),
    );
  const invalid = () =>
    new AdminError("This voucher is invalid, expired, or already attached to a checkout.", 409);
  const lock = (tx: Database, hash: string) =>
    tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`voucher/${environment}/${hash}`},0))`,
    );
  return {
    async find(id: string) {
      const [row] = await db
        .select()
        .from(s.voucherBodies)
        .where(and(bodyWhere(id), gt(s.voucherBodies.physicalExpiresAt, await now(db))));
      return row?.payload ?? null;
    },
    async reserve(id: string, email: string, reference: string) {
      return db.transaction(async (tx) => {
        const hash = digest(reference);
        await lock(tx, hash);
        const at = await now(tx),
          ms = Date.parse(at),
          normalizedEmail = email.trim().toLowerCase();
        const [reservation] = await tx
          .select()
          .from(s.voucherReservations)
          .where(reservationWhere(hash));
        if (
          reservation &&
          (reservation.voucherId !== id ||
            reservation.state !== "held" ||
            reservation.amountMinor !== 5000)
        )
          throw invalid();
        const [body] = await tx
          .select()
          .from(s.voucherBodies)
          .where(and(bodyWhere(id), gt(s.voucherBodies.physicalExpiresAt, at)))
          .for("update");
        const payload = body?.payload;
        if (
          !body ||
          !payload ||
          payload.email !== normalizedEmail ||
          Date.parse(payload.expiresAt) <= ms ||
          payload.redeemedAt ||
          (payload.heldBy && payload.heldBy !== reference)
        )
          throw invalid();
        if (reservation) {
          if (payload.heldBy !== reference) throw invalid();
          return { id, amount: 50 };
        }
        await tx
          .update(s.voucherBodies)
          .set({ payload: { ...payload, heldBy: reference, heldAt: at } })
          .where(bodyWhere(id));
        await tx
          .insert(s.voucherReservations)
          .values({
            environment,
            referenceHash: hash,
            reference,
            voucherId: id,
            amountMinor: 5000,
            state: "held",
            reservedAt: at,
          });
        return { id, amount: 50 };
      });
    },
    async commit(reference: string, id: string, amount: number) {
      if (amount !== 50) return false;
      return db.transaction(async (tx) => {
        const hash = digest(reference);
        await lock(tx, hash);
        const [reservation] = await tx
          .select()
          .from(s.voucherReservations)
          .where(reservationWhere(hash));
        if (!reservation || reservation.voucherId !== id || reservation.amountMinor !== 5000)
          return false;
        if (reservation.state === "paid") return true;
        if (reservation.state !== "held") return false;
        const at = await now(tx),
          [body] = await tx
            .select()
            .from(s.voucherBodies)
            .where(and(bodyWhere(id), gt(s.voucherBodies.physicalExpiresAt, at)))
            .for("update");
        if (
          !body ||
          body.payload.heldBy !== reference ||
          body.payload.redeemedAt ||
          body.amountMinor !== 5000
        )
          return false;
        await tx
          .update(s.voucherBodies)
          .set({
            payload: { ...body.payload, redeemedBy: reference, redeemedAt: at },
            physicalExpiresAt: new Date(Date.parse(at) + 365 * 86400000).toISOString(),
          })
          .where(bodyWhere(id));
        await tx
          .update(s.voucherReservations)
          .set({ state: "paid", paidAt: at })
          .where(reservationWhere(hash));
        return true;
      });
    },
    async release(reference: string, id: string) {
      return db.transaction(async (tx) => {
        const hash = digest(reference);
        await lock(tx, hash);
        const [reservation] = await tx
          .select()
          .from(s.voucherReservations)
          .where(reservationWhere(hash));
        // An imported pointer without a voucher body is unknown, not proof of
        // an unpaid hold. Never turn it into a releasable balance automatically.
        if (!reservation || reservation.voucherId !== id || reservation.state !== "held")
          return false;
        const [body] = await tx.select().from(s.voucherBodies).where(bodyWhere(id)).for("update");
        if (body?.payload.redeemedAt || (body?.payload.heldBy && body.payload.heldBy !== reference))
          return false;
        if (body)
          await tx
            .update(s.voucherBodies)
            .set({ payload: { ...body.payload, heldBy: null, heldAt: null } })
            .where(bodyWhere(id));
        await tx
          .update(s.voucherReservations)
          .set({ state: "released", releasedAt: await now(tx) })
          .where(reservationWhere(hash));
        return true;
      });
    },
    async reward(reviewId: string) {
      const [row] = await db
        .select()
        .from(s.voucherRewards)
        .where(
          and(
            eq(s.voucherRewards.environment, environment),
            eq(s.voucherRewards.reviewId, reviewId),
            or(
              isNull(s.voucherRewards.physicalExpiresAt),
              gt(s.voucherRewards.physicalExpiresAt, await now(db)),
            ),
          ),
        );
      return row?.payload ?? null;
    },
    async dueRewards(at: number) {
      return (
        await db
          .select({ reviewId: s.voucherRewardDue.reviewId })
          .from(s.voucherRewardDue)
          .where(
            and(
              eq(s.voucherRewardDue.environment, environment),
              lte(s.voucherRewardDue.dueAt, new Date(at).toISOString()),
            ),
          )
          .orderBy(asc(s.voucherRewardDue.dueAt), asc(s.voucherRewardDue.reviewId))
          .limit(10)
      ).map((row) => row.reviewId);
    },
    async removeRewardDue(reviewId: string) {
      await db
        .delete(s.voucherRewardDue)
        .where(
          and(
            eq(s.voucherRewardDue.environment, environment),
            eq(s.voucherRewardDue.reviewId, reviewId),
          ),
        );
    },
  };
}
