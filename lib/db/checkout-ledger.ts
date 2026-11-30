import { and, eq, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as s from "./schema";
import { inventoryDomain } from "./inventory-ledger";
import { couponDomain } from "./coupons";
import { voucherDomain } from "./vouchers";
import { AdminError, digest } from "../admin/store";
import { normalizeVoucherCode, parseVoucherMetadata, type VoucherMetadata } from "../vouchers";
import type { CartState } from "../cartReducer";
import { PREORDER_BATCH } from "../inventory/preorders";
type Database = PgDatabase<PgQueryResultHKT, typeof s>;
class UnreconciledAllocation extends Error {}
export function checkoutLedger(db: Database, environment: "live" | "test", clock?: () => Date) {
  const lock = (tx: Database) =>
    tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`inventory/${environment}`},0))`,
    );
  async function discountReservations(tx: Database, reference: string) {
    const hash = digest(reference);
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`coupon:${environment}:${hash}`},0))`,
    );
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`voucher/${environment}/${hash}`},0))`,
    );
    const [coupon] = await tx
      .select()
      .from(s.couponReservations)
      .where(
        and(
          eq(s.couponReservations.environment, environment),
          eq(s.couponReservations.referenceHash, hash),
        ),
      )
      .for("update");
    const [voucher] = await tx
      .select()
      .from(s.voucherReservations)
      .where(
        and(
          eq(s.voucherReservations.environment, environment),
          eq(s.voucherReservations.referenceHash, hash),
        ),
      )
      .for("update");
    return { coupon, voucher };
  }
  async function commitDiscount(tx: Database, reference: string, value: unknown) {
    const metadata = parseVoucherMetadata(value),
      prior = await discountReservations(tx, reference);
    if (!metadata)
      return (value === undefined || value === null) && !prior.coupon && !prior.voucher;
    if (metadata.kind === "coupon" ? !!prior.voucher : !!prior.coupon) return false;
    return metadata.kind === "coupon"
      ? couponDomain(tx, environment, clock).commit(reference, metadata)
      : voucherDomain(tx, environment, clock).commit(reference, metadata.id, metadata.amount);
  }
  async function releaseDiscount(tx: Database, reference: string, value?: unknown) {
    const metadata = parseVoucherMetadata(value),
      prior = await discountReservations(tx, reference),
      unresolved = () => {
        throw Error("discount_release_requires_reconciliation");
      };
    if (!metadata && value !== undefined && value !== null) unresolved();
    if (metadata?.kind === "coupon") {
      if (
        !prior.coupon ||
        prior.coupon.couponId !== metadata.id ||
        prior.coupon.amountMinor !== metadata.amount * 100 ||
        prior.coupon.state !== "held" ||
        prior.voucher
      )
        unresolved();
      await couponDomain(tx, environment, clock).release(reference);
    } else if (metadata) {
      if (
        !prior.voucher ||
        prior.voucher.voucherId !== metadata.id ||
        prior.voucher.amountMinor !== metadata.amount * 100 ||
        prior.voucher.state !== "held" ||
        prior.coupon
      )
        unresolved();
      if (!(await voucherDomain(tx, environment, clock).release(reference, metadata.id)))
        unresolved();
    }
    // Expiry can use an authenticated allocation reference without retaining
    // provider metadata; discover both reservation ledgers under the same lock.
    else {
      if (
        prior.coupon?.state === "paid" ||
        ["paid", "unknown"].includes(prior.voucher?.state ?? "") ||
        (prior.coupon?.state === "held" && prior.voucher?.state === "held")
      )
        unresolved();
      if (prior.coupon?.state === "held")
        await couponDomain(tx, environment, clock).release(reference);
      if (
        prior.voucher?.state === "held" &&
        !(await voucherDomain(tx, environment, clock).release(reference, prior.voucher.voucherId))
      )
        unresolved();
    }
  }
  return {
    async reserve(
      cart: CartState,
      reference: string,
      preorderOnly: boolean,
      consent: CartState,
      discount: { code: unknown; email: string } | undefined,
      validTotal: (voucher?: VoucherMetadata) => boolean,
      batch = PREORDER_BATCH,
    ) {
      return db.transaction(async (tx) => {
        await lock(tx);
        const reservation = await inventoryDomain(tx, environment, clock).reserve(
          cart,
          reference,
          preorderOnly,
          consent,
          batch,
        );
        if (!reservation.reserved) return { ...reservation, voucher: undefined };
        const prior = await discountReservations(tx, reference);
        if (prior.coupon || prior.voucher)
          throw new AdminError("This checkout reference already has a financial reservation.", 409);
        let voucher: VoucherMetadata | undefined;
        if (discount) {
          const code = normalizeVoucherCode(discount.code),
            id = digest(code);
          if (code.startsWith("SMELT-")) {
            if (!/^SMELT-[A-Z0-9_-]{12}$/.test(code))
              throw new AdminError("This voucher is invalid or has expired.", 409);
            voucher = await voucherDomain(tx, environment, clock).reserve(
              id,
              discount.email,
              reference,
            );
          } else
            voucher = await couponDomain(tx, environment, clock).reserve(
              id,
              discount.email,
              reference,
              cart.green + cart.cream,
            );
        }
        if (!validTotal(voucher))
          throw new AdminError("The order total could not be calculated.", 400);
        return { ...reservation, voucher };
      });
    },
    async commit(reference: string, cart: CartState, value: unknown, inventoryRequired: boolean) {
      try {
        return await db.transaction(async (tx) => {
          await lock(tx);
          if (inventoryRequired) {
            const domain = inventoryDomain(tx, environment, clock);
            const committed = reference.startsWith("smeltp-")
              ? await domain.commit(reference, cart)
              : await domain.legacyCommit(reference, cart);
            if (!committed) throw new UnreconciledAllocation();
          }
          if (!(await commitDiscount(tx, reference, value))) throw new UnreconciledAllocation();
          return true;
        });
      } catch (error) {
        if (error instanceof UnreconciledAllocation) return false;
        throw error;
      }
    },
    async release(reference: string, value?: unknown, cutoff?: string, at?: string) {
      return db.transaction(async (tx) => {
        await lock(tx);
        const domain = inventoryDomain(tx, environment, clock);
        const released = reference.startsWith("smeltp-")
          ? await domain.release(reference, cutoff ? "expired" : "released", cutoff, at)
          : await domain.legacyRelease(reference);
        if (released) await releaseDiscount(tx, reference, value);
        return released;
      });
    },
  };
}
