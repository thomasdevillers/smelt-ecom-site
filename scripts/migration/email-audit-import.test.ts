import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as s from "../../lib/db/schema";
import { classify, type Snapshot } from "./baseline";
import { planEmailAudit } from "./email-audit-plan";
import { applyEmailAuditPlan, verifyEmailAuditPlan } from "./email-audit-write";
import { emailAuditDomain } from "../../lib/db/email-audit";
const reference = "smeltp-12345678-1234-4123-8123-123456789abc",
  at = "2026-11-27T12:00:00.000Z";
const report = () => ({
  ranAt: at,
  checked: 1,
  issues: [
    { reference, createdAt: at, green: 1, cream: 0, customer: "missing" as const, owner: null },
  ],
});
function snapshots(): Snapshot[] {
  return ["latest", "handled"].map((kind) => {
    const key = `smelt:email-audit:v1:live:${kind}`;
    return {
      kind: "redis",
      key,
      type: kind === "latest" ? "string" : "hash",
      logical: kind === "latest" ? JSON.stringify(report()) : [[reference, at]],
      pttl: -1,
      expiresAt: null,
      observedAt: at,
      cardinality: 1,
      dump: "",
      checksum: "",
      unstable: false,
      classification: classify(key),
    };
  });
}
const plan = () => planEmailAudit(snapshots(), "archive");
describe("offline email audit planning", () => {
  it("preserves the exact report and first handled time with explicit source ownership", () => {
    expect(plan().rejected).toEqual([]);
    expect(plan().records).toEqual([
      { environment: "live", report: report(), handled: { [reference]: at } },
    ]);
  });
  it("quarantines unknown namespaces, expiring records and malformed reports", () => {
    for (const row of [
      { ...snapshots()[0], key: "smelt:email-audit:v1:unknown:latest" },
      { ...snapshots()[0], expiresAt: at },
      { ...snapshots()[0], logical: JSON.stringify({ ...report(), checked: -1 }) },
    ])
      expect(planEmailAudit([row], "archive").rejected).not.toHaveLength(0);
  });
  it("rejects removals, first-time rewrites and older replacement reports", () => {
    expect(planEmailAudit([], "after", plan()).rejected).not.toHaveLength(0);
    const changed = snapshots();
    changed[1].logical = [[reference, "2026-11-28T12:00:00Z"]];
    expect(planEmailAudit(changed, "after", plan()).rejected).not.toHaveLength(0);
    const older = snapshots();
    older[0].logical = JSON.stringify({ ...report(), ranAt: "2026-11-26T12:00:00Z" });
    expect(planEmailAudit(older, "after", plan()).rejected).not.toHaveLength(0);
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
describe("side-effect-free audit import", () => {
  it("imports and resumes reports/resolutions without creating email jobs", async () => {
    expect(await applyEmailAuditPlan(db, plan())).toMatchObject({ inserted: 1 });
    expect(await applyEmailAuditPlan(db, plan())).toMatchObject({ checkpointed: 1 });
    expect(await verifyEmailAuditPlan(db, plan())).toMatchObject({
      valid: true,
      reports: 1,
      handled: 1,
    });
    expect((await emailAuditDomain(db, "live").get())?.issues).toEqual([]);
    expect(await db.select().from(s.orderNotificationJobs)).toEqual([]);
  });
  it("reconciles only from exact prior state and protects application resolutions", async () => {
    const before = plan(),
      rows = snapshots();
    rows[0].logical = JSON.stringify({
      ...report(),
      ranAt: "2026-11-28T12:00:00.000Z",
      checked: 2,
    });
    const after = planEmailAudit(rows, "after", before);
    await applyEmailAuditPlan(db, before);
    expect(await applyEmailAuditPlan(db, after, before)).toMatchObject({ reconciled: 1 });
    expect((await verifyEmailAuditPlan(db, after)).valid).toBe(true);
    await emailAuditDomain(db, "live").handled("application-new-resolution", at);
    await expect(applyEmailAuditPlan(db, before, after)).rejects.toThrow();
  });
  it("does not overwrite application-owned state or recreate checkpoint-deleted history", async () => {
    await emailAuditDomain(db, "live").save(report());
    await expect(applyEmailAuditPlan(db, plan())).rejects.toThrow();
    await db.delete(s.emailAuditReports);
    await applyEmailAuditPlan(db, plan());
    await db.delete(s.emailAuditReports);
    expect(await applyEmailAuditPlan(db, plan())).toMatchObject({ checkpointed: 1 });
    expect((await verifyEmailAuditPlan(db, plan())).valid).toBe(false);
  });
});
