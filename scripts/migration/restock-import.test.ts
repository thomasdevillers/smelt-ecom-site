import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as s from "../../lib/db/schema";
import { classify, sha256, type Snapshot } from "./baseline";
import { planRestock } from "./restock-plan";
import { applyRestockPlan, verifyRestockPlan } from "./restock-write";
import { restockDomain } from "../../lib/db/restock";
import type { EmailRestockSignup } from "../../lib/restockEmail";
const at = "2026-11-01T12:00:00.000Z",
  key = "smelt:restock-email:v1:live";
const email = "synthetic@example.invalid",
  id = sha256(`${email}:1:0`);
const frozen = {
  from: "sender@example.invalid",
  to: email,
  replyTo: "hello@saunahat.co.za",
  subject: "Frozen",
  text: "Original",
  html: "<p>Original</p>",
};
const signup = () => ({
  id,
  email,
  quantities: { green: 1, cream: 0 },
  waitingColours: ["green"],
  createdAt: at,
  notifiedAt: null,
  consent: "Original selection-specific consent",
  confirmation: { status: "accepted", id: "original-provider", acceptedAt: at },
});
const snapshot = (payload: unknown = signup(), source = key): Snapshot => ({
  kind: "redis",
  key: source,
  type: "hash",
  logical: [[id, JSON.stringify(payload)]],
  pttl: -1,
  expiresAt: null,
  observedAt: at,
  cardinality: 1,
  dump: "",
  checksum: "",
  unstable: false,
  classification: classify(source),
});
const pending = () => ({
  ...signup(),
  confirmation: { status: "pending", startedAt: Date.parse(at), message: frozen },
});
const plan = () => planRestock([snapshot()], "archive");
describe("offline restock planning", () => {
  it("preserves exact contacts, consent, selection, timestamps and accepted provider identity", () => {
    const source = plan();
    expect(source.rejected).toEqual([]);
    expect(source.records[0].requests[0].payload).toEqual(signup());
    expect(source.records[0].jobs[0]).toMatchObject({
      state: "accepted",
      providerId: "original-provider",
      acceptedAt: at,
      message: null,
      firstAttemptAt: null,
      deadlineAt: null,
      availableAt: null,
    });
    expect(plan().digest).toBe(source.digest);
  });
  it("retains legacy omission of notifiedAt instead of inventing a notification time", () => {
    const { notifiedAt, ...legacy } = signup();
    void notifiedAt;
    const source = planRestock([snapshot(legacy)], "archive");
    expect(source.rejected).toEqual([]);
    expect(source.records[0].requests[0].payload).not.toHaveProperty("notifiedAt");
  });
  it("holds imported pending and missing receipts without enqueueing historical messages", () => {
    for (const payload of [pending(), { ...signup(), confirmation: null }]) {
      const row = planRestock([snapshot(payload)], "archive").records[0].jobs[0];
      expect(row.state).toBe("manual_review");
      expect(row.availableAt).toBeNull();
    }
    const job = planRestock([snapshot(pending())], "archive").records[0].jobs[0];
    expect(job.message).toEqual(frozen);
    expect(job.deadlineAt).toBe("2026-11-02T11:00:00.000Z");
  });
  it("preserves the exact WhatsApp hash expiry, not a new 90-day import lifetime", () => {
    const phone = {
      id: sha256("green:27821234567"),
      colour: "green",
      phone: "27821234567",
      createdAt: at,
      notifiedAt: at,
      consent: "Original",
    };
    const row = {
      ...snapshot(),
      key: "smelt:restock:v1:live:legacy-batch",
      logical: [[phone.id, JSON.stringify(phone)]],
      expiresAt: "2026-11-02T12:00:00Z",
    };
    const planned = planRestock([row], "archive");
    expect(planned.rejected).toEqual([]);
    expect(planned.records[0].expiresAt).toBe(row.expiresAt);
    expect(planned.records[0].jobs).toEqual([]);
  });
  it("quarantines unknown namespaces, mismatched IDs, malformed dates and changed pending bodies", () => {
    for (const row of [
      { ...snapshot(), key: "smelt:restock-email:v1:unknown" },
      snapshot({ ...signup(), id: sha256("wrong-id") }),
      snapshot({ ...signup(), createdAt: "bad" }),
      { ...snapshot(), expiresAt: at },
    ])
      expect(planRestock([row], "archive").rejected).not.toHaveLength(0);
    const before = planRestock([snapshot(pending())], "before");
    const changed = {
      ...pending(),
      confirmation: { ...pending().confirmation, message: { ...frozen, text: "Changed" } },
    };
    expect(planRestock([snapshot(changed)], "after", before).rejected).not.toHaveLength(0);
  });
  it("preserves original attempt evidence when final source acceptance drops the pending message", () => {
    const before = planRestock([snapshot(pending())], "before");
    const after = planRestock(
      [{ ...snapshot(), observedAt: "2026-11-02T12:00:00Z" }],
      "after",
      before,
    );
    expect(after.rejected).toEqual([]);
    expect(after.records[0].jobs[0]).toMatchObject({
      state: "accepted",
      firstAttemptAt: at,
      deadlineAt: "2026-11-02T11:00:00.000Z",
      recordedAt: at,
    });
  });
  it("requires reviewed handling for removals, signup recreation and terminal provider changes", () => {
    expect(planRestock([], "after", plan()).rejected).not.toHaveLength(0);
    expect(
      planRestock([snapshot({ ...signup(), createdAt: "2026-11-02T12:00:00Z" })], "after", plan())
        .rejected,
    ).not.toHaveLength(0);
    expect(
      planRestock(
        [
          snapshot({
            ...signup(),
            confirmation: { ...signup().confirmation, id: "changed-provider" },
          }),
        ],
        "after",
        plan(),
      ).rejected,
    ).not.toHaveLength(0);
  });
  it("recognizes only expiring scoped rate counters as operational exclusions", () => {
    const counter = {
      ...snapshot(),
      key: `smelt:restock-email:v1:live:email:${sha256(email)}`,
      type: "string",
      logical: "1",
      expiresAt: "2026-11-02T12:00:00Z",
    };
    expect(planRestock([counter], "archive")).toMatchObject({
      ignoredOperationalKeys: 1,
      records: [],
      rejected: [],
    });
    expect(planRestock([{ ...counter, expiresAt: null }], "archive").rejected).not.toHaveLength(0);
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
describe("side-effect-free restock import", () => {
  it("imports and checkpoints accepted history without creating a sendable job", async () => {
    expect(await applyRestockPlan(db, plan())).toMatchObject({ inserted: 1 });
    expect(await applyRestockPlan(db, plan())).toMatchObject({ checkpointed: 1 });
    expect(await verifyRestockPlan(db, plan())).toMatchObject({
      valid: true,
      signups: 1,
      accepted: 1,
      held: 0,
    });
    expect(await restockDomain(db, "live").claim()).toBeNull();
    expect(await restockDomain(db, "test").list(key)).toEqual([]);
  });
  it("never activates imported pending/missing confirmations", async () => {
    const source = planRestock([snapshot(pending())], "archive");
    await applyRestockPlan(db, source);
    expect((await verifyRestockPlan(db, source)).valid).toBe(true);
    expect(await restockDomain(db, "live").claim()).toBeNull();
    expect((await db.select().from(s.restockConfirmationJobs))[0].message).toEqual(frozen);
  });
  it("reconciles an exact pending-to-accepted transition without resetting the first attempt", async () => {
    const before = planRestock([snapshot(pending())], "before"),
      after = planRestock([snapshot()], "after", before);
    await applyRestockPlan(db, before);
    expect(await applyRestockPlan(db, after, before)).toMatchObject({ reconciled: 1 });
    expect((await verifyRestockPlan(db, after)).valid).toBe(true);
    expect(
      new Date(
        (await db.select().from(s.restockConfirmationJobs))[0].firstAttemptAt!,
      ).toISOString(),
    ).toBe(at);
  });
  it("protects application changes and never recreates checkpoint-deleted contacts", async () => {
    const before = planRestock([snapshot(pending())], "before"),
      after = planRestock([snapshot()], "after", before);
    await applyRestockPlan(db, before);
    await restockDomain(db, "live").update(key, id, "remove");
    await expect(applyRestockPlan(db, after, before)).rejects.toThrow();
    expect(await applyRestockPlan(db, before)).toMatchObject({ checkpointed: 1 });
    expect(await restockDomain(db, "live").list(key)).toEqual([]);
    expect((await verifyRestockPlan(db, before)).valid).toBe(false);
  });
  it("does not overwrite application-owned records or bypass quarantines", async () => {
    await restockDomain(db, "live").save(key, "email", {
      ...signup(),
      confirmation: null,
    } as EmailRestockSignup);
    await expect(applyRestockPlan(db, plan())).rejects.toThrow();
    await expect(
      applyRestockPlan(db, planRestock([snapshot(undefined, "smelt:unknown")], "bad")),
    ).rejects.toThrow();
  });
  it("detects unexpected durable receipts, including for an empty source", async () => {
    await applyRestockPlan(db, plan());
    expect((await verifyRestockPlan(db, planRestock([], "empty"))).valid).toBe(false);
    await db.delete(s.restockRequests);
    expect((await verifyRestockPlan(db, plan())).valid).toBe(false);
  });
});
