import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "./schema";
import { couponDomain } from "./coupons";
import {
  createCoupon,
  findCoupon,
  listCoupons,
  reserveCoupon,
  commitCoupon,
  releaseCoupon,
  setCouponActive,
  setCouponMinimum,
} from "../coupons";
import { digest } from "../admin/store";
import { couponStore } from "../couponPersistence";
const mocks = vi.hoisted(() => ({ redis: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("./client", () => ({ postgresStore: () => ({ db }) }));
vi.mock("../couponPersistence", async (original) => ({
  ...(await original<typeof import("../couponPersistence")>()),
  sqlCoupons: async () => couponDomain(db, "test"),
}));
vi.mock("../admin/store", async (original) => ({
  ...(await original<typeof import("../admin/store")>()),
  adminStore: () => {
    mocks.redis();
    throw new Error("Inactive Redis coupon access forbidden.");
  },
}));
const client = new PGlite({ extensions: { pg_trgm } }),
  db = drizzle(client, { schema: s });
const code = "SYNTHETIC100",
  id = digest(code),
  email = "synthetic@example.invalid";
beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
}, 30000);
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  vi.resetAllMocks();
  await client.exec("truncate environments cascade");
  vi.stubEnv("COUPON_STORE", "postgres");
  vi.stubEnv("COUPONS_PAUSED", "false");
  vi.stubEnv("ORDER_STORE", "postgres");
  vi.stubEnv("PAYSTACK_EVENT_STORE", "postgres");
  vi.stubEnv("PAYSTACK_SECRET_KEY", "sk_test_synthetic");
  vi.stubEnv("VERCEL_ENV", "");
});
afterEach(() => vi.unstubAllEnvs());
describe("transactional SQL coupon ledger", () => {
  it("retains exact public DTOs while storing money in minor units", async () => {
    const created = await createCoupon(code.toLowerCase(), 100, 3, 2);
    expect(await findCoupon(code)).toEqual(created);
    expect(await listCoupons()).toEqual([created]);
    expect((await db.select().from(s.coupons))[0]).toMatchObject({
      amountMinor: 10000,
      held: 0,
      redeemed: 0,
      uses: 0,
    });
    expect(await couponDomain(db, "live").find(id)).toBeNull();
    expect(mocks.redis).not.toHaveBeenCalled();
  });
  it("enforces permanent unique codes and serializes competing reservations without oversubscription", async () => {
    await createCoupon(code, 100, 1);
    await expect(createCoupon(code, 100, 1)).rejects.toThrow("already exists");
    const outcomes = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => reserveCoupon(code, email, `synthetic-${i}`, 2)),
    );
    expect(outcomes.filter((row) => row.status === "fulfilled")).toHaveLength(1);
    expect(await findCoupon(code)).toMatchObject({ held: 1, redeemed: 0 });
    expect(await db.select().from(s.couponReservations)).toHaveLength(1);
  });
  it("makes same-reference holds idempotent, but rejects changed email/coupon identities", async () => {
    await createCoupon(code, 100, 2);
    await createCoupon("OTHER100", 100, 2);
    const metadata = await reserveCoupon(code, email, "synthetic-reference", 2);
    expect(await reserveCoupon(code, email.toUpperCase(), "synthetic-reference", 2)).toEqual(
      metadata,
    );
    await expect(
      reserveCoupon(code, "other@example.invalid", "synthetic-reference", 2),
    ).rejects.toThrow();
    await expect(reserveCoupon("OTHER100", email, "synthetic-reference", 2)).rejects.toThrow();
    expect(await findCoupon(code)).toMatchObject({ held: 1 });
  });
  it("counts successful uses per distinct customer, not per webhook or order", async () => {
    await createCoupon(code, 100, 3);
    const a = await reserveCoupon(code, email, "synthetic-a", 2),
      b = await reserveCoupon(code, email, "synthetic-b", 2);
    await Promise.all([commitCoupon("synthetic-a", a), commitCoupon("synthetic-a", a)]);
    expect(await commitCoupon("synthetic-b", b)).toBe(true);
    expect(await findCoupon(code)).toMatchObject({ held: 0, redeemed: 2, uses: 1 });
    expect(await db.select().from(s.couponCustomers)).toHaveLength(1);
    expect(await commitCoupon("synthetic-a", { ...a, amount: 101 })).toBe(false);
  });
  it("releases exactly once and cannot release or reuse paid/released identities", async () => {
    await createCoupon(code, 100, 2);
    const metadata = await reserveCoupon(code, email, "synthetic-release", 2);
    await Promise.all([releaseCoupon("synthetic-release"), releaseCoupon("synthetic-release")]);
    expect(await findCoupon(code)).toMatchObject({ held: 0, redeemed: 0 });
    expect(await commitCoupon("synthetic-release", metadata)).toBe(false);
    await expect(reserveCoupon(code, email, "synthetic-release", 2)).rejects.toThrow();
    const paid = await reserveCoupon(code, email, "synthetic-paid", 2);
    await commitCoupon("synthetic-paid", paid);
    await releaseCoupon("synthetic-paid");
    expect(await findCoupon(code)).toMatchObject({ held: 0, redeemed: 1 });
  });
  it("keeps existing holds valid across deactivation, while enforcing current minimums", async () => {
    await createCoupon(code, 100, 2, 2);
    await expect(reserveCoupon(code, email, "synthetic-small", 1)).rejects.toThrow("minimum");
    const metadata = await reserveCoupon(code, email, "synthetic-held", 2);
    await setCouponActive(code, false);
    expect(await reserveCoupon(code, email, "synthetic-held", 2)).toEqual(metadata);
    await expect(reserveCoupon(code, email, "synthetic-new", 2)).rejects.toThrow();
    await setCouponMinimum(code, 3);
    await expect(reserveCoupon(code, email, "synthetic-held", 2)).rejects.toThrow("minimum");
    expect(await commitCoupon("synthetic-held", metadata)).toBe(true);
  });
  it("keeps counter invariants enforced by SQL, not only preflight checks", async () => {
    await createCoupon(code, 100, 1);
    await expect(db.update(s.coupons).set({ held: -1 })).rejects.toThrow();
    await expect(db.update(s.coupons).set({ held: 2 })).rejects.toThrow();
    await expect(db.update(s.coupons).set({ amountMinor: 10001 })).rejects.toThrow();
    expect(await findCoupon(code)).toMatchObject({ held: 0, redeemed: 0 });
  });
  it("fails closed for pauses, invalid selectors and preview access without Redis fallback", async () => {
    await createCoupon(code, 100, 1);
    vi.stubEnv("COUPONS_PAUSED", "true");
    await expect(reserveCoupon(code, email, "synthetic-paused", 2)).rejects.toThrow("paused");
    await expect(
      commitCoupon("synthetic-paused", { kind: "coupon", id, amount: 100 }),
    ).rejects.toThrow("paused");
    await expect(releaseCoupon("synthetic-paused")).rejects.toThrow("paused");
    expect(await listCoupons()).toHaveLength(1);
    vi.stubEnv("COUPONS_PAUSED", "typo");
    await expect(createCoupon("OTHER100", 100, 1)).rejects.toThrow("invalid");
    vi.stubEnv("VERCEL_ENV", "preview");
    expect(() => couponStore()).toThrow("previews");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("COUPON_STORE", "typo");
    expect(() => couponStore()).toThrow("invalid");
    expect(mocks.redis).not.toHaveBeenCalled();
  });
});
