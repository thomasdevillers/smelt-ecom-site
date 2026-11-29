import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import * as s from "./schema";
import { followupDomain } from "./followups";
import { cartEmailDomain } from "./cart-emails";
import { voucherDomain } from "./vouchers";
import { parseFollowup } from "../checkout/checkoutFollowup";
import { digest } from "../admin/store";
const client = new PGlite({ extensions: { pg_trgm } }),
  db = drizzle(client, { schema: s });
let ms = Date.now();
const cart = cartEmailDomain(db, "test", () => new Date(ms)),
  vouchers = voucherDomain(db, "test", () => new Date(ms)),
  followups = followupDomain(db, "test", () => new Date(ms));
const input = {
  id: "a7f2c83c-c1a9-4567-9345-cc49a8f01234",
  email: "synthetic@example.invalid",
  name: "Synthetic",
  cart: { green: 1, cream: 0 },
  marketingConsent: true,
};
const message = {
  from: "sender@example.invalid",
  to: input.email,
  subject: "Never sent",
  text: "Frozen",
  html: "<p>Frozen</p>",
};
const lead = () => parseFollowup(input, ms - 3600000)!;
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
  ]);
});
async function campaign() {
  const value = lead();
  await followups.save(value, true);
  return { value, campaign: await cart.create(value, () => message) };
}
it("atomically creates one voucher, campaign, both links and one frozen send job under contention", async () => {
  const value = lead();
  await followups.save(value, true);
  const created = await Promise.all(
    Array.from({ length: 8 }, () => cart.create(value, () => message)),
  );
  expect(new Set(created.map((row) => row.voucher.code)).size).toBe(1);
  expect(await db.select().from(s.voucherBodies)).toHaveLength(1);
  expect(await db.select().from(s.cartCampaigns)).toHaveLength(1);
  expect(await db.select().from(s.cartLinks)).toHaveLength(2);
  const jobs = await db.select().from(s.cartEmailReceipts);
  expect(jobs).toHaveLength(1);
  expect(jobs[0].state).toBe("queued");
  expect(jobs[0].message).toEqual(message);
  expect(await cartEmailDomain(db, "live").get(value.id)).toBeNull();
});
it("rolls back issuance and all links if durable message preparation fails", async () => {
  const value = lead();
  await followups.save(value, true);
  await expect(cart.create(value, () => ({ ...message, from: "" }))).rejects.toThrow(
    "invalid_cart_email_message",
  );
  for (const table of [s.voucherBodies, s.cartCampaigns, s.cartLinks, s.cartEmailReceipts])
    expect(await db.select().from(table)).toEqual([]);
});
it("holds another generation's unresolved message instead of dispatching its old recipient or voucher", async () => {
  const { campaign: original, value } = await campaign();
  await db.delete(s.cartReceiptBindings);
  const [job] = await db
    .update(s.cartEmailReceipts)
    .set({ id: "e".repeat(64), generation: "f".repeat(64) })
    .returning();
  const held = await cart.claim(original, value, message);
  expect(held).toMatchObject({
    id: job.id,
    state: "manual_review",
    reason: "previous_generation_unresolved",
  });
  expect(await db.select().from(s.cartEmailReceipts)).toHaveLength(1);
});
it("does not downgrade a paid campaign using a stale worker snapshot", async () => {
  const { campaign: original } = await campaign();
  await cart.stop(original, "paid");
  await cart.stop(original, "manual");
  expect((await cart.get(original.id))?.status).toBe("paid");
});
it("requires the current opted-in lead and original first-send due window", async () => {
  const value = parseFollowup(input, ms)!;
  await followups.save(value, true);
  await expect(cart.create(value, () => message)).rejects.toThrow("not_due");
  const dueLead = lead();
  await followups.save(dueLead, true);
  await expect(cart.create(dueLead, () => message)).rejects.toThrow(); // Stale save cannot replace a newer lead.
  await followups.save(
    { ...value, marketingConsent: false, consentAt: null, consentVersion: null },
    true,
  );
  await expect(cart.create(value, () => message)).rejects.toThrow("changed_or_suppressed");
  expect(await db.select().from(s.voucherBodies)).toEqual([]);
});
it("makes voucher reserve/commit idempotent and prevents release or reuse of paid references", async () => {
  const { campaign: row } = await campaign(),
    id = digest(row.voucher.code),
    reference = "synthetic-paid";
  expect(await vouchers.reserve(id, input.email, reference)).toEqual({ id, amount: 50 });
  const before = (await db.select().from(s.voucherBodies))[0];
  ms += 1000;
  expect(await vouchers.reserve(id, input.email, reference)).toEqual({ id, amount: 50 });
  expect((await db.select().from(s.voucherBodies))[0].payload.heldAt).toEqual(
    before.payload.heldAt,
  );
  expect(await vouchers.commit(reference, id, 50)).toBe(true);
  expect(await vouchers.commit(reference, id, 50)).toBe(true);
  expect(await vouchers.release(reference, id)).toBe(false);
  await expect(vouchers.reserve(id, input.email, "different-reference")).rejects.toThrow();
  expect((await vouchers.find(id))!.redeemedBy).toBe(reference);
  expect(await vouchers.commit(reference, id, 51)).toBe(false);
});
it("accepts exactly one of eight competing reservations for a single-use voucher", async () => {
  const { campaign: row } = await campaign(),
    id = digest(row.voucher.code);
  const outcomes = await Promise.allSettled(
    Array.from({ length: 8 }, (_, index) =>
      vouchers.reserve(id, input.email, `synthetic-${index}`),
    ),
  );
  expect(outcomes.filter((row) => row.status === "fulfilled")).toHaveLength(1);
  expect(await db.select().from(s.voucherReservations)).toHaveLength(1);
});
it("preserves a released permanent identity without resetting voucher expiry", async () => {
  const { campaign: row } = await campaign(),
    id = digest(row.voucher.code);
  const before = (await db.select().from(s.voucherBodies))[0];
  await vouchers.reserve(id, input.email, "synthetic-release");
  expect(await vouchers.release("synthetic-release", id)).toBe(true);
  expect(await vouchers.release("synthetic-release", id)).toBe(false);
  expect((await db.select().from(s.voucherBodies))[0].physicalExpiresAt).toBe(
    before.physicalExpiresAt,
  );
  expect(await vouchers.commit("synthetic-release", id, 50)).toBe(false);
  await expect(vouchers.reserve(id, input.email, "synthetic-release")).rejects.toThrow();
  await expect(vouchers.reserve(id, "wrong@example.invalid", "new-reference")).rejects.toThrow();
});
it("retains missing-body imported pointers as unknown, never as a newly spendable balance", async () => {
  const reference = "synthetic-orphan",
    id = digest("SMELT-SYNTHETIC000");
  await db.insert(s.voucherReservations).values({
    environment: "test",
    referenceHash: digest(reference),
    voucherId: id,
    state: "unknown",
    reference: null,
    amountMinor: null,
    sourceValue: id,
  });
  await expect(vouchers.reserve(id, input.email, reference)).rejects.toThrow();
  expect(await vouchers.commit(reference, id, 50)).toBe(false);
  expect(await vouchers.release(reference, id)).toBe(false);
  expect((await db.select().from(s.voucherReservations))[0].state).toBe("unknown");
  expect(await db.select().from(s.voucherBodies)).toEqual([]);
});
it("claims one frozen email and advances the campaign/queue only after durable acceptance", async () => {
  const { campaign: row, value } = await campaign();
  const claims = await Promise.all(
    Array.from({ length: 8 }, () => cart.claim(row, value, message)),
  );
  const winners = claims.filter((row) => row?.state === "sending");
  expect(winners).toHaveLength(1);
  await expect(cart.finalize(row, 0)).rejects.toThrow("not_durably_accepted");
  await cart.settle(winners[0]!, "accepted", "synthetic-provider-id");
  expect(await cart.finalize(row, 0)).toBe(true);
  expect(await cart.finalize(row, 0)).toBe(false);
  expect(await cart.get(row.id)).toMatchObject({ nextStep: 1, nextDue: ms + 23 * 3600000 });
  const due = (await db.select().from(s.followupDue)).find((row) => row.kind === "customer")!;
  expect(Date.parse(due.dueAt)).toBe(ms + 23 * 3600000);
});
it("holds expired sending leases and never restarts a frozen retry window", async () => {
  const { campaign: row, value } = await campaign(),
    claimed = (await cart.claim(row, value, message))!;
  ms += 60001;
  await expect(cart.settle(claimed, "accepted", "synthetic")).rejects.toThrow("lease_lost");
  expect(await cart.claim(row, value, message)).toMatchObject({
    state: "manual_review",
    reason: "expired_send_lease",
    attempts: 1,
  });
});
it("keeps recovery private and preserves unsubscribe tokens after their campaign expires", async () => {
  const { campaign: row } = await campaign();
  expect(await cart.recovery(row.recoveryToken)).toMatchObject({
    email: input.email,
    voucher: row.voucher,
  });
  expect(await cart.recovery("different-token")).toBeNull();
  ms += 31 * 86400000;
  await cart.cleanup();
  expect(await cart.get(row.id)).toBeNull();
  expect(await cart.recovery(row.recoveryToken)).toBeNull();
  expect(await cart.unsubscribe(row.unsubscribeToken)).toBe(true);
  expect(await cart.suppressed(input.email)).toMatchObject({ source: "customer" });
  expect(await db.select().from(s.cartCampaigns)).toEqual([]);
  expect(await db.select().from(s.voucherBodies)).toEqual([]);
});
it("keeps accepted identities after TTL cleanup and uses a fresh generation only for fresh opted-in activity", async () => {
  const { campaign: row, value } = await campaign(),
    claimed = (await cart.claim(row, value, message))!;
  await cart.settle(claimed, "accepted", "synthetic-provider-id");
  const old = (await db.select().from(s.cartEmailReceipts))[0];
  ms += 31 * 86400000;
  await cart.cleanup();
  const retained = (await db.select().from(s.cartEmailReceipts))[0];
  expect(retained).toMatchObject({
    state: "accepted",
    payload: null,
    message: null,
    providerId: "synthetic-provider-id",
  });
  const fresh = lead();
  await followups.save(fresh, true);
  await cart.create(fresh, () => message);
  const jobs = await db.select().from(s.cartEmailReceipts);
  expect(jobs).toHaveLength(2);
  expect(jobs.find((job) => job.id !== old.id)!.generation).not.toBe(old.generation);
});
it("binds a still-valid legacy step receipt to a later campaign without making it sendable again", async () => {
  const start = ms,
    { campaign: original, value } = await campaign();
  const first = (await cart.claim(original, value, message))!;
  await cart.settle(first, "accepted", "old-step-zero");
  await cart.finalize(original, 0);
  ms = start + 25 * 3600000; // Step one began two hours after its original due time.
  const oldStepOne = (await cart.get(original.id))!,
    oldJob = (await cart.claim(oldStepOne, value, message))!;
  await cart.settle(oldJob, "accepted", "old-step-one");
  ms = start + 30 * 86400000 + 60000;
  const fresh = lead();
  await followups.save(fresh, true);
  const renewed = await cart.create(fresh, () => message),
    newFirst = (await cart.claim(renewed, fresh, message))!;
  await cart.settle(newFirst, "accepted", "new-step-zero");
  await cart.finalize(renewed, 0);
  ms += 23 * 3600000;
  const next = (await cart.get(renewed.id))!,
    retained = (await cart.claim(next, fresh, message))!;
  expect(retained).toMatchObject({ id: oldJob.id, state: "accepted", providerId: "old-step-one" });
  expect(await cart.finalize(next, 1)).toBe(true);
  expect(await db.select().from(s.cartEmailReceipts)).toHaveLength(3); // No fourth send job created.
  const generation = (await db.select().from(s.cartCampaigns))[0].generation;
  expect(
    (await db.select().from(s.cartReceiptBindings)).find(
      (row) => row.generation === generation && row.step === 1,
    )?.receiptId,
  ).toBe(oldJob.id);
});
