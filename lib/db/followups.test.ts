import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import * as s from "./schema";
import { followupDomain } from "./followups";
import { parseFollowup, type FollowupNotice } from "../checkout/checkoutFollowup";
import { followupStore, followupsPaused } from "../followupPersistence";
import { planFollowups, type FollowupPlan } from "../../scripts/migration/followup-plan";
import { applyFollowupPlan, verifyFollowupPlan } from "../../scripts/migration/followup-write";
import type { Snapshot } from "../../scripts/migration/baseline";
import { digest } from "../admin/store";
const client = new PGlite({ extensions: { pg_trgm } }),
  db = drizzle(client, { schema: s });
let ms = Date.parse("2026-11-29T10:00:00Z");
const domain = followupDomain(db, "test", () => new Date(ms));
const input = {
  id: "a7f2c83c-c1a9-4567-9345-cc49a8f01234",
  email: "synthetic@example.invalid",
  name: "Synthetic",
  cart: { green: 1, cream: 0 },
  marketingConsent: true,
};
const lead = () => parseFollowup(input, ms - 3600000)!;
const notice = (value = lead()): FollowupNotice => ({
  lead: value,
  startedAt: ms,
  delivered: false,
  message: {
    from: "sender@example.invalid",
    to: "owner@example.invalid",
    subject: "Synthetic",
    text: "Synthetic",
  },
});
beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
}, 30000);
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  ms = Date.parse("2026-11-29T10:00:00Z");
  await client.exec("truncate environments cascade; truncate migration_imports");
  await db.insert(s.environments).values([
    { id: "test", paymentMode: "test" },
    { id: "live", paymentMode: "live" },
  ]);
});
afterEach(() => vi.unstubAllEnvs());
describe("SQL followup leads, due work and frozen notices", () => {
  it("saves exact DTOs and both due queues atomically, isolated by environment", async () => {
    const value = lead();
    await domain.save(value, true);
    expect(await domain.get(value.id)).toEqual(value);
    expect(await domain.due("owner", ms)).toEqual([value.id]);
    expect(await domain.due("customer", ms)).toEqual([value.id]);
    expect(await followupDomain(db, "live").get(value.id)).toBeNull();
  });
  it("preserves creation/closure and rejects stale saves without resetting retention", async () => {
    const value = lead();
    await domain.save(value, true);
    await domain.close(value);
    const before = (await db.select().from(s.followupLeads))[0];
    await domain.save({ ...value, createdAt: ms, updatedAt: ms, version: "new-version" }, true);
    expect(await domain.get(value.id)).toMatchObject({
      createdAt: value.createdAt,
      ownerClosed: true,
    });
    expect(await domain.due("owner", ms + 10000000)).toEqual([]);
    const current = (await db.select().from(s.followupLeads))[0];
    ms += 1000;
    expect(await domain.save(value, false)).toBe(false);
    expect((await db.select().from(s.followupLeads))[0]).toEqual(current);
    expect(before.expiresAt).toEqual(current.expiresAt);
  });
  it("withdraws customer consent without resurrecting owner work", async () => {
    const value = lead();
    await domain.save(value, true);
    await domain.save(
      { ...value, updatedAt: ms, marketingConsent: false, consentAt: null, consentVersion: null },
      true,
    );
    expect(await domain.due("customer", ms + 10000000)).toEqual([]);
    expect(await domain.get(value.id)).toMatchObject({ marketingConsent: false, consentAt: null });
  });
  it("version guards close and claim against a changed lead", async () => {
    const value = lead();
    await domain.save(value, true);
    await domain.save({ ...value, updatedAt: ms, version: "changed" }, true);
    await domain.close(value);
    expect(await domain.get(value.id)).not.toHaveProperty("ownerClosed");
    expect(await domain.claim(value, notice(value))).toBeNull();
  });
  it("claims a single frozen notice and settles an accepted outcome only once", async () => {
    const value = lead();
    await domain.save(value, true);
    const rows = await Promise.all(
      Array.from({ length: 8 }, () => domain.claim(value, notice(value))),
    );
    const claimed = rows.filter((row) => row?.state === "sending");
    expect(claimed).toHaveLength(1);
    await domain.settle(claimed[0]!, "accepted");
    await expect(domain.settle(claimed[0]!, "accepted")).rejects.toThrow("lease_lost");
    const saved = await domain.claim(value, {
      ...notice(value),
      message: { ...notice(value).message, text: "Changed" },
    });
    expect(saved).toMatchObject({
      state: "accepted",
      attempts: 1,
      payload: { delivered: true, message: { text: "Synthetic" } },
    });
  });
  it("holds expired leases and never grants a new original send window", async () => {
    const value = lead();
    await domain.save(value, true);
    const row = (await domain.claim(value, notice(value)))!;
    ms += 60001;
    await expect(domain.settle(row, "accepted")).rejects.toThrow("lease_lost");
    expect(await domain.claim(value, notice(value))).toMatchObject({
      state: "manual_review",
      reason: "expired_send_lease",
      attempts: 1,
    });
  });
  it("retries only inside the original deadline with the original message", async () => {
    const value = lead();
    await domain.save(value, true);
    const row = (await domain.claim(value, notice(value)))!;
    await domain.settle(row, "retry");
    expect(await domain.claim(value, notice(value))).toBeNull();
    ms += 5 * 60000;
    const retry = (await domain.claim(value, {
      ...notice(value),
      message: { ...notice(value).message, text: "Changed" },
    }))!;
    expect(retry.payload).toEqual(row.payload);
    expect(retry.deadlineAt).toEqual(row.deadlineAt);
    await domain.settle(retry, "retry");
    ms += 23 * 3600000;
    expect(await domain.claim(value, notice(value))).toMatchObject({
      state: "manual_review",
      reason: "original_send_window_expired",
    });
  });
  it("enforces expiry on reads and removes expired bodies without resetting queues", async () => {
    const value = lead();
    await domain.save(value, true);
    await domain.claim(value, notice(value));
    ms += 10 * 86400000 + 1;
    expect(await domain.get(value.id)).toBeNull();
    expect(await domain.cleanup()).toEqual({ expiredLeads: 1, expiredNotices: 1 });
    expect(await domain.due("customer", ms)).toEqual([value.id]);
    await domain.remove("customer", value.id);
    expect(await domain.due("customer", ms)).toEqual([]);
  });
  it("fails closed for previews, invalid selectors, pauses and non-SQL dependencies", () => {
    const env = {
      FOLLOWUP_STORE: "postgres",
      ORDER_STORE: "postgres",
      PAYSTACK_EVENT_STORE: "postgres",
      PAYSTACK_SECRET_KEY: "sk_test_synthetic",
    };
    expect(followupStore(env)).toBe("postgres");
    expect(() => followupStore({ ...env, VERCEL_ENV: "preview" })).toThrow("previews");
    expect(() => followupStore({ ...env, ORDER_STORE: "redis" })).toThrow("requires");
    expect(() => followupStore({ FOLLOWUP_STORE: "unknown" })).toThrow("invalid");
    vi.stubEnv("FOLLOWUPS_PAUSED", "unknown");
    expect(() => followupsPaused()).toThrow("invalid");
  });
});
function capture(value = lead(), delivered = true) {
  const expiresAt = new Date(ms + 86400000).toISOString();
  const row = (key: string, logical: unknown, type = "string", expiry: string | null = expiresAt) =>
    ({
      key,
      logical,
      type,
      expiresAt: expiry,
      observedAt: new Date(ms).toISOString(),
      unstable: false,
    }) as Snapshot;
  const keys = [
    `smelt:followup:v1:checkout:${value.id}`,
    "smelt:followup:v1:due",
    "smelt:followup:v1:customer-due",
    `smelt:followup:v1:notice:${digest(value.email)}`,
  ];
  const snapshots = [
    row(keys[0], value),
    row(keys[1], [[value.id, ms]], "zset", null),
    row(keys[2], [[value.id, ms + 1000]], "zset", null),
    row(keys[3], { ...notice(value), delivered }),
  ];
  const ownership = Object.fromEntries(keys.map((key) => [key, "test" as const]));
  return { snapshots, ownership };
}
describe("offline approved followup import", () => {
  it("preserves exact payloads, physical expiries, due scores and accepted receipts", async () => {
    const source = capture(),
      plan = planFollowups(source.snapshots, "archive", source.ownership);
    expect(plan.rejected).toEqual([]);
    expect(await applyFollowupPlan(db, plan)).toEqual({
      inserted: 1,
      checkpointed: 0,
      reconciled: 0,
    });
    expect(await applyFollowupPlan(db, plan)).toEqual({
      inserted: 0,
      checkpointed: 1,
      reconciled: 0,
    });
    expect(await verifyFollowupPlan(db, plan)).toMatchObject({
      valid: true,
      leads: 1,
      due: 2,
      notices: 1,
    });
    expect((await domain.get(input.id))!.consentAt).toEqual(
      (source.snapshots[0].logical as ReturnType<typeof lead>).consentAt,
    );
  });
  it("holds every imported undelivered notice without creating a retry window", async () => {
    const source = capture(lead(), false),
      plan = planFollowups(source.snapshots, "archive", source.ownership);
    expect(plan.records[0].notices[0]).toMatchObject({
      state: "manual_review",
      attempts: 0,
      availableAt: null,
    });
    await applyFollowupPlan(db, plan);
    expect(await domain.claim(lead(), notice())).toBeNull(); // Different lead version.
    const value = source.snapshots[0].logical as ReturnType<typeof lead>;
    expect(await domain.claim(value, notice(value))).toMatchObject({
      state: "manual_review",
      attempts: 0,
    });
  });
  it("quarantines unknown ownership, invalid consent, unstable records and wrong notice hashes", () => {
    const source = capture();
    expect(planFollowups(source.snapshots, "archive", {}).rejected).toHaveLength(4);
    const changed = structuredClone(source.snapshots);
    (changed[0].logical as ReturnType<typeof lead>).consentAt = null;
    changed[1].unstable = true;
    changed[3].key = `smelt:followup:v1:notice:${"0".repeat(64)}`;
    source.ownership[changed[3].key] = "test";
    expect(planFollowups(changed, "archive", source.ownership).rejected).toHaveLength(3);
  });
  it("rejects stale checkpoints and refuses to overwrite post-import writes", async () => {
    const source = capture(),
      plan = planFollowups(source.snapshots, "archive", source.ownership);
    await applyFollowupPlan(db, plan);
    await db.update(s.followupLeads).set({ payload: { ...lead(), name: "New SQL write" } });
    expect((await verifyFollowupPlan(db, plan)).valid).toBe(false);
    await expect(applyFollowupPlan(db, plan)).rejects.toThrow();
  });
  it("requires an exact baseline for reconciled changes and cannot reset accepted notices", async () => {
    const source = capture(),
      plan = planFollowups(source.snapshots, "archive", source.ownership);
    await applyFollowupPlan(db, plan);
    const refreshed = structuredClone(source.snapshots);
    (refreshed[0].logical as ReturnType<typeof lead>).updatedAt = ms;
    const next = planFollowups(refreshed, "newarchive", source.ownership, plan);
    expect(await applyFollowupPlan(db, next, plan)).toEqual({
      inserted: 0,
      checkpointed: 0,
      reconciled: 1,
    });
    expect((await verifyFollowupPlan(db, next)).valid).toBe(true);
    (refreshed[3].logical as FollowupNotice).delivered = false;
    expect(planFollowups(refreshed, "newarchive", source.ownership, next).rejected).toHaveLength(1);
  });
  it("does not delete a missing body before its original expiry", async () => {
    const source = capture(),
      plan = planFollowups(source.snapshots, "archive", source.ownership);
    await applyFollowupPlan(db, plan);
    // Use a future deadline independent of the test's fixed runtime clock.
    plan.records[0].leads[0].expiresAt = new Date(Date.now() + 86400000).toISOString();
    await db.update(s.followupLeads).set({ expiresAt: plan.records[0].leads[0].expiresAt });
    await db
      .update(s.migrationImports)
      .set({
        sourceHash: digest(
          (await import("../../scripts/migration/review-custom-plan")).canonical(plan.records[0]),
        ),
      });
    const next = planFollowups(source.snapshots.slice(1), "newarchive", source.ownership, plan);
    await expect(applyFollowupPlan(db, next, plan as FollowupPlan)).rejects.toThrow();
    expect(
      await db.select().from(s.followupLeads).where(eq(s.followupLeads.id, input.id)),
    ).toHaveLength(1);
  });
});
