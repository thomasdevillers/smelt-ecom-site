import { eq, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as s from "../../lib/db/schema";
import { canonical } from "./review-custom-plan";
import { sha256 } from "./baseline";
import { ImportConflict } from "./review-custom-write";
import type { CouponImport, CouponPlan } from "./coupon-plan";
type Database = PgDatabase<PgQueryResultHKT, typeof s>;
const hash = (value: unknown) => sha256(canonical(value));
function expected(group: CouponImport) {
  return {
    coupons: group.coupons.map((row) => ({
      environment: group.environment,
      id: row.id,
      code: row.payload.code,
      amountMinor: row.payload.amount * 100,
      minHats: row.payload.minHats ?? null,
      maxUses: row.payload.maxUses,
      redeemed: row.payload.redeemed,
      held: row.payload.held,
      uses: row.payload.uses,
      active: row.payload.active,
      createdAt: new Date(row.payload.createdAt).toISOString(),
      details: row.payload,
    })),
    reservations: group.reservations.map((row) => ({
      environment: group.environment,
      referenceHash: row.referenceHash,
      reference: null,
      couponId: row.payload.id,
      email: row.payload.email,
      amountMinor: row.payload.amount * 100,
      state: row.payload.status,
      reservedAt: null,
      paidAt: null,
      releasedAt: null,
      sourcePayload: row.payload,
    })),
    customers: group.customers.flatMap((row) =>
      row.emails.map((email) => ({
        environment: group.environment,
        couponId: row.couponId,
        email,
      })),
    ),
  };
}
function consistent(group: CouponImport) {
  if (
    new Set(group.coupons.map((row) => row.id)).size !== group.coupons.length ||
    new Set(group.reservations.map((row) => row.referenceHash)).size !==
      group.reservations.length ||
    new Set(group.customers.map((row) => row.couponId)).size !== group.customers.length
  )
    return false;
  const ids = new Set(group.coupons.map((row) => row.id));
  if (
    group.reservations.some((row) => !ids.has(row.payload.id)) ||
    group.customers.some((row) => !ids.has(row.couponId))
  )
    return false;
  return group.coupons.every((row) => {
    const reservations = group.reservations.filter((value) => value.payload.id === row.id);
    const paid = reservations.filter((value) => value.payload.status === "paid");
    const customers = group.customers.find((value) => value.couponId === row.id)?.emails ?? [];
    return (
      reservations.every((value) => value.payload.amount === row.payload.amount) &&
      reservations.filter((value) => value.payload.status === "held").length === row.payload.held &&
      paid.length === row.payload.redeemed &&
      customers.length === row.payload.uses &&
      canonical([...new Set(paid.map((value) => value.payload.email))].sort()) ===
        canonical([...customers].sort())
    );
  });
}
function immutableHistory(old: CouponImport, next: CouponImport) {
  return (
    old.coupons.every((row) => {
      const value = next.coupons.find((item) => item.id === row.id)?.payload;
      return (
        value &&
        value.code === row.payload.code &&
        value.amount === row.payload.amount &&
        value.createdAt === row.payload.createdAt &&
        value.maxUses === row.payload.maxUses &&
        value.redeemed >= row.payload.redeemed &&
        value.uses >= row.payload.uses
      );
    }) &&
    old.reservations.every((row) => {
      const value = next.reservations.find(
        (item) => item.referenceHash === row.referenceHash,
      )?.payload;
      return (
        value &&
        value.id === row.payload.id &&
        value.amount === row.payload.amount &&
        value.email === row.payload.email &&
        (row.payload.status === "held" || canonical(value) === canonical(row.payload))
      );
    })
  );
}
function ordered(value: {
  coupons: { id: string; createdAt: string }[];
  reservations: { referenceHash: string }[];
  customers: { couponId: string; email: string }[];
}) {
  return {
    coupons: value.coupons
      .map((row) => ({ ...row, createdAt: new Date(row.createdAt).toISOString() }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    reservations: value.reservations.sort((a, b) => a.referenceHash.localeCompare(b.referenceHash)),
    customers: value.customers.sort((a, b) =>
      `${a.couponId}:${a.email}`.localeCompare(`${b.couponId}:${b.email}`),
    ),
  };
}
async function current(db: Database, environment: string) {
  return {
    coupons: await db.select().from(s.coupons).where(eq(s.coupons.environment, environment)),
    reservations: await db
      .select()
      .from(s.couponReservations)
      .where(eq(s.couponReservations.environment, environment)),
    customers: await db
      .select()
      .from(s.couponCustomers)
      .where(eq(s.couponCustomers.environment, environment)),
  };
}
export async function applyCouponPlan(
  db: Database,
  plan: CouponPlan,
  baseline?: CouponPlan,
  report: (row: { id: string; outcome: string }) => Promise<void> = async () => {},
) {
  if (
    plan.rejected.length ||
    baseline?.rejected.length ||
    plan.records.some((row) => !consistent(row)) ||
    (baseline && plan.baselineDigest !== baseline.digest) ||
    baseline?.records.some(
      (old) => !plan.records.some((row) => row.environment === old.environment),
    )
  )
    throw new ImportConflict();
  const counts = { inserted: 0, checkpointed: 0, reconciled: 0 };
  for (const group of plan.records) {
    const id = `phase7:coupons:${group.environment}`;
    const outcome = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${id}, 0))`);
      const [prior] = await tx
        .select()
        .from(s.migrationImports)
        .where(eq(s.migrationImports.id, id));
      if (prior && prior.targetTable !== "coupons") throw new ImportConflict();
      if (prior?.sourceHash === hash(group)) return "checkpointed" as const;
      const old = baseline?.records.find((row) => row.environment === group.environment),
        found = await current(tx, group.environment);
      if (
        prior
          ? !old ||
            !immutableHistory(old, group) ||
            prior.sourceHash !== hash(old) ||
            canonical(ordered(found)) !== canonical(ordered(expected(old)))
          : found.coupons.length || found.reservations.length || found.customers.length
      )
        throw new ImportConflict();
      await tx
        .insert(s.environments)
        .values({ id: group.environment, paymentMode: group.environment })
        .onConflictDoNothing();
      const [namespace] = await tx
        .select()
        .from(s.environments)
        .where(eq(s.environments.id, group.environment));
      if (namespace.paymentMode !== group.environment) throw new ImportConflict();
      const next = expected(group);
      for (const row of next.coupons) {
        if (old?.coupons.some((value) => value.id === row.id)) {
          await tx
            .update(s.coupons)
            .set(row)
            .where(
              sql`${s.coupons.environment} = ${group.environment} and ${s.coupons.id} = ${row.id}`,
            );
        } else await tx.insert(s.coupons).values(row);
      }
      for (const row of next.reservations) {
        if (old?.reservations.some((value) => value.referenceHash === row.referenceHash)) {
          await tx
            .update(s.couponReservations)
            .set(row)
            .where(
              sql`${s.couponReservations.environment} = ${group.environment} and ${s.couponReservations.referenceHash} = ${row.referenceHash}`,
            );
        } else await tx.insert(s.couponReservations).values(row);
      }
      for (const row of next.customers) {
        if (
          !old?.customers
            .find((value) => value.couponId === row.couponId)
            ?.emails.includes(row.email)
        )
          await tx.insert(s.couponCustomers).values(row);
      }
      await tx
        .insert(s.migrationImports)
        .values({
          id,
          sourceHash: hash(group),
          archiveChecksum: plan.archiveChecksum,
          targetTable: "coupons",
          importedAt: new Date().toISOString(),
        })
        .onConflictDoUpdate({
          target: s.migrationImports.id,
          set: { sourceHash: hash(group), archiveChecksum: plan.archiveChecksum },
        });
      return prior ? ("reconciled" as const) : ("inserted" as const);
    });
    counts[outcome]++;
    await report({ id, outcome });
  }
  return counts;
}
export async function verifyCouponPlan(db: Database, plan: CouponPlan) {
  if (plan.rejected.length || plan.records.some((row) => !consistent(row)))
    throw new ImportConflict();
  const mismatches: string[] = [];
  await db.transaction(async (tx) => {
    await tx.execute(sql`set transaction isolation level repeatable read read only`);
    for (const group of plan.records) {
      const found = await current(tx, group.environment);
      if (canonical(ordered(found)) !== canonical(ordered(expected(group))))
        mismatches.push(group.environment);
    }
    const environments = new Set(plan.records.map((row) => row.environment));
    const coupons = await tx.select({ environment: s.coupons.environment }).from(s.coupons);
    for (const row of coupons)
      if (!environments.has(row.environment as "live" | "test"))
        mismatches.push("unexpected-coupon-namespace");
  });
  return {
    valid: mismatches.length === 0,
    coupons: plan.records.reduce((n, row) => n + row.coupons.length, 0),
    reservations: plan.records.reduce((n, row) => n + row.reservations.length, 0),
    held: plan.records.reduce(
      (n, row) => n + row.coupons.reduce((n, value) => n + value.payload.held, 0),
      0,
    ),
    redeemed: plan.records.reduce(
      (n, row) => n + row.coupons.reduce((n, value) => n + value.payload.redeemed, 0),
      0,
    ),
    mismatches,
  };
}
