import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as s from "../../lib/db/schema";
import { classify, sha256, type Snapshot } from "./baseline";
import { planCoupons } from "./coupon-plan";
import { applyCouponPlan, verifyCouponPlan } from "./coupon-write";
import { couponDomain } from "../../lib/db/coupons";
const code = "SYNTHETIC100",
  id = sha256(code),
  reference = "synthetic-reference",
  refHash = sha256(reference),
  email = "synthetic@example.invalid",
  at = "2026-11-01T12:00:00.000Z";
const coupon = () => ({
  code,
  amount: 100,
  maxUses: 5,
  uses: 0,
  redeemed: 0,
  held: 1,
  active: true,
  createdAt: at,
});
const snapshot = (
  suffix: string,
  value: unknown,
  type = "string",
  environment = "live",
): Snapshot => {
  const key = `smelt:coupons:v1:${environment}:${suffix}`;
  return {
    kind: "redis",
    key,
    type,
    logical: type === "string" ? JSON.stringify(value) : value,
    pttl: -1,
    expiresAt: null,
    observedAt: at,
    cardinality: 1,
    dump: "",
    checksum: "",
    unstable: false,
    classification: classify(key),
  };
};
const snapshots = (environment = "live") => [
  snapshot(`code:${id}`, coupon(), "string", environment),
  snapshot("index", [[id, true]], "set", environment),
  snapshot(
    `reservation:${refHash}`,
    { id, amount: 100, email, status: "held" },
    "string",
    environment,
  ),
];
const plan = () => planCoupons(snapshots(), "archive");
const paid = () => [
  snapshot(`code:${id}`, { ...coupon(), held: 0, redeemed: 1, uses: 1 }),
  snapshot("index", [[id, true]], "set"),
  snapshot(`reservation:${refHash}`, { id, amount: 100, email, status: "paid" }),
  snapshot(`code:${id}:customers`, [[email, true]], "set"),
];
describe("offline coupon financial reconciliation", () => {
  it("preserves exact counters, scoped ownership and opaque reference hashes", () => {
    expect(plan().rejected).toEqual([]);
    expect(plan().records[0]).toMatchObject({
      environment: "live",
      coupons: [{ id, payload: coupon() }],
      reservations: [
        { referenceHash: refHash, payload: { id, amount: 100, email, status: "held" } },
      ],
    });
    expect(plan().digest).toBe(plan().digest);
  });
  it("quarantines counter/customer/index discrepancies instead of correcting money or eligibility", () => {
    const wrongCounters = snapshots();
    wrongCounters[0] = snapshot(`code:${id}`, { ...coupon(), held: 2 });
    expect(planCoupons(wrongCounters, "bad").rejected).not.toHaveLength(0);
    expect(
      planCoupons(
        snapshots().filter((row) => !row.key.endsWith(":index")),
        "bad",
      ).rejected,
    ).not.toHaveLength(0);
    expect(
      planCoupons(
        paid().filter((row) => !row.key.endsWith(":customers")),
        "bad",
      ).rejected,
    ).not.toHaveLength(0);
    expect(
      planCoupons(
        [
          snapshot(
            "index",
            [
              [id, true],
              [id, true],
            ],
            "set",
          ),
        ],
        "bad",
      ).rejected,
    ).not.toHaveLength(0);
  });
  it("quarantines unknown scopes, expiring financial records and orphan reservations", () => {
    expect(planCoupons(snapshots("unknown"), "bad").rejected).not.toHaveLength(0);
    expect(planCoupons([{ ...snapshots()[0], expiresAt: at }], "bad").rejected).not.toHaveLength(0);
    expect(planCoupons([snapshots()[2]], "bad").rejected).not.toHaveLength(0);
  });
  it("accepts held-to-paid reconciliation but rejects terminal rewrites and usage/limit resets", () => {
    const before = plan(),
      after = planCoupons(paid(), "after", before);
    expect(after.rejected).toEqual([]);
    expect(planCoupons(snapshots(), "rewind", after).rejected).not.toHaveLength(0);
    const changed = snapshots();
    changed[0] = snapshot(`code:${id}`, { ...coupon(), maxUses: 6 });
    expect(planCoupons(changed, "changed-limit", before).rejected).not.toHaveLength(0);
    expect(planCoupons([], "removed", before).rejected).not.toHaveLength(0);
  });
});
const client = new PGlite({ extensions: { pg_trgm } }),
  db = drizzle(client, { schema: s });
beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
}, 30000);
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  await client.exec("truncate environments, migration_imports cascade");
});
describe("side-effect-free coupon ledger import", () => {
  it("imports/resumes existing holds without redeeming, releasing or inventing dates/references", async () => {
    expect(await applyCouponPlan(db, plan())).toMatchObject({ inserted: 1 });
    expect(await applyCouponPlan(db, plan())).toMatchObject({ checkpointed: 1 });
    expect(await verifyCouponPlan(db, plan())).toMatchObject({ valid: true, held: 1, redeemed: 0 });
    const [reservation] = await db.select().from(s.couponReservations);
    expect(reservation).toMatchObject({
      referenceHash: refHash,
      reference: null,
      state: "held",
      amountMinor: 10000,
      reservedAt: null,
      paidAt: null,
      releasedAt: null,
    });
    expect(await couponDomain(db, "live").find(id)).toEqual(coupon());
    expect(await couponDomain(db, "test").find(id)).toBeNull();
  });
  it("keeps the same code and identities separated across live/test namespaces", async () => {
    const source = planCoupons([...snapshots(), ...snapshots("test")], "both");
    await applyCouponPlan(db, source);
    expect(await db.select().from(s.coupons)).toHaveLength(2);
    expect(await db.select().from(s.couponReservations)).toHaveLength(2);
    expect((await verifyCouponPlan(db, source)).valid).toBe(true);
  });
  it("reconciles a source-paid reservation without triggering or replaying a payment action", async () => {
    const before = plan(),
      after = planCoupons(paid(), "after", before);
    await applyCouponPlan(db, before);
    expect(await applyCouponPlan(db, after, before)).toMatchObject({ reconciled: 1 });
    expect((await verifyCouponPlan(db, after)).valid).toBe(true);
    expect(
      await couponDomain(db, "live").commit(reference, { kind: "coupon", id, amount: 100 }),
    ).toBe(true);
    expect(await couponDomain(db, "live").find(id)).toMatchObject({
      redeemed: 1,
      held: 0,
      uses: 1,
    });
    expect((await db.select().from(s.couponReservations))[0].paidAt).toBeNull();
  });
  it("protects newer application changes and never restores stale balances", async () => {
    const before = plan(),
      after = planCoupons(paid(), "after", before);
    await applyCouponPlan(db, before);
    await couponDomain(db, "live").release(reference);
    await expect(applyCouponPlan(db, after, before)).rejects.toThrow();
    expect(await couponDomain(db, "live").find(id)).toMatchObject({ held: 0, redeemed: 0 });
    expect(await applyCouponPlan(db, before)).toMatchObject({ checkpointed: 1 });
    expect((await verifyCouponPlan(db, before)).valid).toBe(false);
  });
  it("refuses application-owned state and malformed counter plans", async () => {
    await couponDomain(db, "live").create({ ...coupon(), held: 0 });
    await expect(applyCouponPlan(db, plan())).rejects.toThrow();
    const malformed = structuredClone(plan());
    malformed.records[0].coupons[0].payload.held = 2;
    await expect(applyCouponPlan(db, malformed)).rejects.toThrow();
  });
  it("resumes after durable commit/report interruption without duplicating reservations", async () => {
    await expect(
      applyCouponPlan(db, plan(), undefined, async () => {
        throw new Error("Synthetic report interruption");
      }),
    ).rejects.toThrow();
    expect(await applyCouponPlan(db, plan())).toMatchObject({ checkpointed: 1 });
    expect(await db.select().from(s.couponReservations)).toHaveLength(1);
    expect((await verifyCouponPlan(db, plan())).valid).toBe(true);
  });
});
