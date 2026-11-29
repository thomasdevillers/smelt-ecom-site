import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import * as s from "../../lib/db/schema";
import { createAbandonedCartVoucher } from "../../lib/vouchers";
import type { CartCampaign } from "../../lib/cartEmailSequence";
import { digest } from "../../lib/admin/store";
import { cartEmailDomain } from "../../lib/db/cart-emails";
import { planCartVouchers } from "./cart-voucher-plan";
import { applyCartVoucherPlan, verifyCartVoucherPlan } from "./cart-voucher-write";
import type { Snapshot } from "./baseline";
const client = new PGlite({ extensions: { pg_trgm } }),
  db = drizzle(client, { schema: s });
const now = Date.now(),
  at = new Date(now).toISOString(),
  id = "a7f2c83c-c1a9-4567-9345-cc49a8f01234",
  email = "synthetic@example.invalid";
beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
}, 30000);
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  await client.exec("truncate environments cascade; truncate migration_imports");
});
function source(pending = false) {
  const voucher = createAbandonedCartVoucher(email, id, new Date(now - 2 * 3600000)),
    reference = "synthetic-paid-reference",
    orphanHash = digest("synthetic-orphan-reference"),
    missingVoucherId = digest("synthetic-missing-voucher");
  const campaign: CartCampaign = {
    id,
    email,
    name: "Synthetic",
    cart: { green: 1, cream: 0 },
    leadVersion: "synthetic-version",
    createdAt: now - 2 * 3600000,
    updatedAt: now - 2 * 3600000,
    nextStep: 0,
    nextDue: now - 2 * 3600000,
    status: pending ? "manual" : "active",
    recoveryToken: "r".repeat(43),
    unsubscribeToken: "u".repeat(43),
    voucher: voucher.reward,
  };
  const physical = new Date(now + 28 * 86400000).toISOString(),
    record = {
      ...voucher.record,
      heldBy: reference,
      heldAt: new Date(now - 3600000).toISOString(),
      redeemedBy: reference,
      redeemedAt: new Date(now - 1800000).toISOString(),
    },
    message = {
      from: "from@example.invalid",
      to: email,
      subject: "Frozen",
      text: "Never resent",
      html: "<p>Never resent</p>",
    };
  const row = (key: string, logical: unknown, expiresAt = physical): Snapshot =>
    ({ key, logical, expiresAt, type: "string", observedAt: at, unstable: false }) as Snapshot;
  const rows = [
    row(
      `smelt:vouchers:v1:test:code:${voucher.id}`,
      record,
      new Date(now + 365 * 86400000).toISOString(),
    ),
    row(`smelt:vouchers:v1:test:reservation:${orphanHash}`, missingVoucherId),
    row(`smelt:cart-email:v1:test:campaign:${id}`, campaign),
    row(
      `smelt:cart-email:v1:test:receipt:${id}:0`,
      pending
        ? { status: "pending", startedAt: now - 24 * 3600000, message, failedAttempts: 2 }
        : {
            status: "accepted",
            id: "synthetic-provider-id",
            acceptedAt: new Date(now - 1800000).toISOString(),
          },
    ),
    row(
      `smelt:cart-email:v1:test:recovery:${digest(campaign.recoveryToken)}`,
      id,
      new Date(now + 8 * 86400000).toISOString(),
    ),
    row(
      `smelt:cart-email:v1:test:unsubscribe:${digest(campaign.unsubscribeToken)}`,
      { email, id },
      new Date(now + 700 * 86400000).toISOString(),
    ),
    row(
      `smelt:cart-email:v1:test:unsubscribe:${digest("old-token".repeat(6))}`,
      { email: "older@example.invalid", id: "b7f2c83c-c1a9-4567-9345-cc49a8f01234" },
      new Date(now + 600 * 86400000).toISOString(),
    ),
  ];
  return { rows, voucher, campaign, reference, orphanHash, missingVoucherId, physical };
}
it("preserves original TTLs, accepted identities, paid guards and unsubscribe links without parents", async () => {
  const input = source(),
    plan = planCartVouchers(input.rows, "synthetic-source");
  expect(plan.rejected).toEqual([]);
  expect(plan.records[0].links).toHaveLength(3);
  expect(plan.records[0].reservations).toHaveLength(2);
  expect(
    plan.records[0].reservations.find((row) => row.referenceHash === input.orphanHash),
  ).toMatchObject({
    state: "unknown",
    reference: null,
    amountMinor: null,
    reservedAt: null,
    paidAt: null,
    sourceExpiresAt: input.physical,
    sourceValue: input.missingVoucherId,
  });
  expect(await applyCartVoucherPlan(db, plan)).toEqual({
    inserted: 1,
    checkpointed: 0,
    reconciled: 0,
  });
  expect(await applyCartVoucherPlan(db, plan)).toEqual({
    inserted: 0,
    checkpointed: 1,
    reconciled: 0,
  });
  expect(await verifyCartVoucherPlan(db, plan)).toMatchObject({
    valid: true,
    campaigns: 1,
    links: 3,
    receipts: 1,
    voucherBodies: 1,
    reservations: 2,
  });
  const [job] = await db.select().from(s.cartEmailReceipts);
  expect(job).toMatchObject({
    state: "accepted",
    providerId: "synthetic-provider-id",
    idempotencyKey: `cart-recovery/${id}/0`,
    firstAttemptAt: null,
    deadlineAt: null,
    message: null,
    attempts: 0,
  });
  expect(await cartEmailDomain(db, "test").recovery(input.campaign.recoveryToken)).toMatchObject({
    email,
    voucher: input.voucher.reward,
  });
  expect(await cartEmailDomain(db, "test").unsubscribe("old-token".repeat(6))).toBe(true);
  expect(await cartEmailDomain(db, "test").suppressed("older@example.invalid")).not.toBeNull();
});
it("holds the original expired pending window without manufacturing a fresh send attempt", async () => {
  const input = source(true),
    plan = planCartVouchers(input.rows, "synthetic-source");
  expect(plan.rejected).toEqual([]);
  await applyCartVoucherPlan(db, plan);
  const [row] = await db.select().from(s.cartEmailReceipts);
  expect(row).toMatchObject({
    state: "manual_review",
    attempts: 0,
    reason: "imported_ambiguous_delivery",
    payload: { status: "pending", failedAttempts: 2 },
  });
  expect(Date.parse(row.firstAttemptAt!)).toBe(now - 24 * 3600000);
  expect(Date.parse(row.deadlineAt!)).toBe(now - 3600000);
});
it("does not recreate a missing but still-valid campaign voucher body", () => {
  const input = source();
  const rows = input.rows.filter((row) => !row.key.includes(":code:"));
  expect(
    planCartVouchers(rows, "source").rejected.some(
      (row) => row.reason === "active-campaign-voucher-body-mismatch",
    ),
  ).toBe(true);
  const campaign = rows.find((row) => row.key.includes(":campaign:"))!.logical as CartCampaign;
  campaign.voucher.expiresAt = new Date(now - 1).toISOString();
  expect(planCartVouchers(rows, "source").rejected).toEqual([]);
});
it("quarantines unknown namespaces, unstable records and contradictory redemption identities", () => {
  const input = source(),
    duplicate = structuredClone(input.rows[0]);
  duplicate.key = `smelt:vouchers:v1:test:code:${"a".repeat(64)}`;
  expect(
    planCartVouchers([...input.rows, duplicate], "source").rejected.some(
      (row) => row.reason === "voucher-reference-used-by-multiple-codes",
    ),
  ).toBe(true);
  input.rows[0].unstable = true;
  expect(planCartVouchers(input.rows, "source").rejected.length).toBeGreaterThan(0);
});
it("checks the target even when a checkpoint matches, and refuses newer SQL writes or terminal resets", async () => {
  const input = source(),
    plan = planCartVouchers(input.rows, "source");
  await applyCartVoucherPlan(db, plan);
  const next = planCartVouchers(input.rows, "new-archive", plan);
  expect(await applyCartVoucherPlan(db, next, plan)).toEqual({
    inserted: 0,
    checkpointed: 1,
    reconciled: 0,
  });
  await db.update(s.cartEmailReceipts).set({ reason: "new-sql-evidence" });
  expect((await verifyCartVoucherPlan(db, plan)).valid).toBe(false);
  await expect(applyCartVoucherPlan(db, plan)).rejects.toThrow();
  const changed = structuredClone(input.rows);
  (changed.find((row) => row.key.includes(":receipt:"))!.logical as { status: string }).status =
    "manual";
  expect(planCartVouchers(changed, "new-source", plan).rejected.length).toBeGreaterThan(0);
});
it("keeps receipts whose campaign expired as unbound permanent evidence without guessing a creation date", async () => {
  const input = source();
  const rows = input.rows.filter(
    (row) => !row.key.includes(":campaign:") && !row.key.includes(":recovery:"),
  );
  const plan = planCartVouchers(rows, "orphan-source");
  expect(plan.rejected).toEqual([]);
  expect(plan.records[0].campaigns).toEqual([]);
  expect(plan.records[0].bindings).toEqual([]);
  expect(plan.records[0].receipts[0]).toMatchObject({
    state: "accepted",
    firstAttemptAt: null,
    deadlineAt: null,
  });
  await applyCartVoucherPlan(db, plan);
  expect((await verifyCartVoucherPlan(db, plan)).valid).toBe(true);
});
