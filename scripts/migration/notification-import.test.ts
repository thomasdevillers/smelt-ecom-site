import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as s from "../../lib/db/schema";
import { classify, sha256, type Snapshot } from "./baseline";
import { planNotificationReceipts } from "./notification-plan";
import { applyNotificationPlan, verifyNotificationPlan } from "./notification-write";
import { orderNotificationDomain } from "../../lib/db/order-notifications";

const reference = "synthetic-order",
  hash = sha256(reference);
const key = `smelt:order-confirmation:v1:${hash}`;
const at = "2026-11-01T12:00:00.000Z";
const message = {
  from: "sender@example.invalid",
  to: "synthetic@example.invalid",
  subject: "Frozen",
  html: "<p>Frozen original</p>",
  text: "Frozen original",
};
const snapshot = (value: unknown, source = key): Snapshot => ({
  kind: "redis",
  key: source,
  type: "string",
  logical: JSON.stringify(value),
  pttl: -1,
  expiresAt: null,
  observedAt: at,
  cardinality: 1,
  dump: "",
  checksum: "",
  unstable: false,
  classification: classify(source),
});
const accepted = () => snapshot({ status: "accepted", id: "original-provider-id" });
const pending = () => snapshot({ status: "pending", startedAt: Date.parse(at), message });
const plan = () => planNotificationReceipts([accepted()], "archive", { [key]: "test" });

describe("offline order notification receipt planning", () => {
  it("preserves acceptance/provider identity without inventing recipients, dates or order links", () => {
    const result = plan();
    expect(result.rejected).toEqual([]);
    expect(result.records[0]).toMatchObject({
      environment: "test",
      id: `order-confirmation/${hash}`,
      sourceKey: key,
      state: "accepted",
      providerId: "original-provider-id",
      message: null,
      firstAttemptAt: null,
      acceptedAt: null,
      orderReference: null,
    });
    expect(plan().digest).toBe(result.digest);
  });
  it("requires explicit ownership even when the reference is known", () => {
    expect(
      planNotificationReceipts([accepted()], "archive", {}, { live: [reference] }).rejected[0]
        .reason,
    ).toBe("notification-ownership-needs-explicit-resolution");
    const result = planNotificationReceipts(
      [accepted()],
      "archive",
      { [key]: "test" },
      { live: [reference] },
    );
    expect(result.records[0].orderReference).toBeNull();
  });
  it("does not reject unrelated preserved manual/review reference stubs", () => {
    const result = planNotificationReceipts(
      [accepted()],
      "archive",
      { [key]: "test" },
      { test: [reference, "manual:preserved-review-stub"] },
    );
    expect(result.rejected).toEqual([]);
    expect(result.records[0].orderReference).toBe(reference);
  });
  it("retains original pending message/deadline as a non-actionable manual case", () => {
    const row = planNotificationReceipts([pending()], "archive", { [key]: "test" }).records[0];
    expect(row.state).toBe("manual_review");
    expect(row.message).toEqual(message);
    expect(row.firstAttemptAt).toBe(at);
    expect(row.deadlineAt).toBe("2026-11-02T11:00:00.000Z");
  });
  it("preserves an earlier first-attempt time when final source acceptance drops it", () => {
    const before = planNotificationReceipts([pending()], "before", { [key]: "test" });
    const after = planNotificationReceipts([accepted()], "after", { [key]: "test" }, {}, before);
    expect(after.rejected).toEqual([]);
    expect(after.records[0]).toMatchObject({
      state: "accepted",
      firstAttemptAt: at,
      deadlineAt: "2026-11-02T11:00:00.000Z",
      providerId: "original-provider-id",
    });
  });
  it("quarantines removals, modified accepted IDs and renewed pending windows", () => {
    const before = plan();
    expect(
      planNotificationReceipts([], "after", { [key]: "test" }, {}, before).rejected,
    ).not.toHaveLength(0);
    expect(
      planNotificationReceipts(
        [snapshot({ status: "accepted", id: "different-provider" })],
        "after",
        { [key]: "test" },
        {},
        before,
      ).rejected,
    ).not.toHaveLength(0);
    const oldPending = planNotificationReceipts([pending()], "before", { [key]: "test" });
    expect(
      planNotificationReceipts(
        [snapshot({ status: "pending", startedAt: Date.now(), message })],
        "after",
        { [key]: "test" },
        {},
        oldPending,
      ).rejected,
    ).not.toHaveLength(0);
  });
  it("quarantines malformed, expiring and unstable receipts, not silently dropping them", () => {
    for (const row of [
      snapshot({ status: "accepted" }),
      { ...accepted(), expiresAt: at },
      { ...accepted(), unstable: true },
      { ...accepted(), type: "hash" },
    ])
      expect(
        planNotificationReceipts([row], "archive", { [key]: "test" }).rejected,
      ).not.toHaveLength(0);
  });
});
const client = new PGlite({ extensions: { pg_trgm } }),
  db = drizzle(client, { schema: s });
beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
}, 30_000);
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  await client.exec("truncate environments, migration_imports cascade");
});
describe("side-effect-free notification import", () => {
  it("imports/resumes accepted history without making it sendable", async () => {
    expect(await applyNotificationPlan(db, plan())).toMatchObject({ inserted: 1 });
    expect(await applyNotificationPlan(db, plan())).toMatchObject({ checkpointed: 1, inserted: 0 });
    expect(await verifyNotificationPlan(db, plan())).toMatchObject({ valid: true, accepted: 1 });
    expect(await orderNotificationDomain(db, "test").claim()).toBeNull();
  });
  it("never schedules imported pending receipts or resets their original windows", async () => {
    const source = planNotificationReceipts([pending()], "archive", { [key]: "test" });
    await applyNotificationPlan(db, source);
    const stored = (await db.select().from(s.orderNotificationJobs))[0];
    expect(stored.state).toBe("manual_review");
    expect(stored.availableAt).toBeNull();
    expect(stored.message).toEqual(message);
    expect(await orderNotificationDomain(db, "test").claim()).toBeNull();
  });
  it("reconciles acceptance using exact old state while retaining the original retry start", async () => {
    const before = planNotificationReceipts([pending()], "before", { [key]: "test" });
    const after = planNotificationReceipts([accepted()], "after", { [key]: "test" }, {}, before);
    await applyNotificationPlan(db, before);
    expect(await applyNotificationPlan(db, after, before)).toMatchObject({ reconciled: 1 });
    expect((await verifyNotificationPlan(db, after)).valid).toBe(true);
    expect(
      new Date((await db.select().from(s.orderNotificationJobs))[0].firstAttemptAt!).toISOString(),
    ).toBe(at);
  });
  it("protects newer destination changes and does not recreate deleted receipts", async () => {
    const before = planNotificationReceipts([pending()], "before", { [key]: "test" });
    const after = planNotificationReceipts([accepted()], "after", { [key]: "test" }, {}, before);
    await applyNotificationPlan(db, before);
    await db.update(s.orderNotificationJobs).set({ reason: "newer-operator-evidence" });
    await expect(applyNotificationPlan(db, after, before)).rejects.toThrow();
    await db.delete(s.orderNotificationJobs);
    expect(await applyNotificationPlan(db, before)).toMatchObject({ checkpointed: 1 });
    expect(await db.select().from(s.orderNotificationJobs)).toHaveLength(0);
  });
  it("does not overwrite an application-owned receipt or bypass a quarantine", async () => {
    await db.insert(s.environments).values({ id: "test", paymentMode: "test" });
    await db
      .insert(s.orderNotificationJobs)
      .values({ ...plan().records[0], providerId: "application-owned", recordedAt: at });
    await expect(applyNotificationPlan(db, plan())).rejects.toThrow();
    expect((await db.select().from(s.orderNotificationJobs))[0].providerId).toBe(
      "application-owned",
    );
    await expect(
      applyNotificationPlan(db, planNotificationReceipts([accepted()], "archive", {})),
    ).rejects.toThrow();
  });
  it("resumes safely after an interrupted outcome report and awaits all in-flight records", async () => {
    const rows = Array.from({ length: 6 }, (_, i) =>
      snapshot(
        { status: "accepted", id: `provider-${i}` },
        `smelt:order-confirmation:v1:${sha256(`synthetic-${i}`)}`,
      ),
    );
    const source = planNotificationReceipts(
      rows,
      "archive",
      Object.fromEntries(rows.map((row) => [row.key, "test" as const])),
    );
    let first = true;
    await expect(
      applyNotificationPlan(db, source, undefined, async () => {
        if (first) {
          first = false;
          throw new Error("Synthetic interruption");
        }
      }),
    ).rejects.toThrow();
    await applyNotificationPlan(db, source);
    expect(await db.select().from(s.orderNotificationJobs)).toHaveLength(6);
    expect((await verifyNotificationPlan(db, source)).valid).toBe(true);
  });
  it("detects source/target disagreement and unexpected records even for an empty source", async () => {
    await applyNotificationPlan(db, plan());
    expect(
      (await verifyNotificationPlan(db, planNotificationReceipts([], "empty", {}))).valid,
    ).toBe(false);
    await db
      .update(s.orderNotificationJobs)
      .set({ providerId: "changed" })
      .where(eq(s.orderNotificationJobs.environment, "test"));
    expect((await verifyNotificationPlan(db, plan())).valid).toBe(false);
  });
});
