import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import * as s from "./schema";
import { customerCampaignDomain } from "./customer-campaigns";
import type { CustomerCampaignReceipt } from "../customerCampaignTypes";
import { digest } from "../admin/store";
import { planCustomerCampaigns } from "../../scripts/migration/customer-campaign-plan";
import type { Snapshot } from "../../scripts/migration/baseline";
import {
  applyCustomerCampaignPlan,
  verifyCustomerCampaignPlan,
} from "../../scripts/migration/customer-campaign-write";
const client = new PGlite({ extensions: { pg_trgm } }),
  db = drizzle(client, { schema: s }),
  domain = customerCampaignDomain(db, "test", "synthetic");
const message = { subject: "Synthetic", text: "Never sent", html: "<p>Never sent</p>" };
const day = () => new Date().toISOString().slice(0, 10);
function receipt(index = 0): CustomerCampaignReceipt {
  const email = `synthetic-${index}@example.invalid`;
  return {
    email,
    references: [`synthetic-order-${index}`],
    status: "pending",
    startedAt: new Date().toISOString(),
    idempotencyKey: `smelt:customer-thank-you:v1:test:synthetic:${digest(email)}`,
  };
}
beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
}, 30000);
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  await client.exec("truncate environments cascade; truncate migration_imports");
  await db.insert(s.environments).values([
    { id: "test", paymentMode: "test" },
    { id: "live", paymentMode: "live" },
  ]);
});
it("records the frozen pending attempt and quota together before any provider work", async () => {
  const value = receipt(),
    hash = digest(value.email);
  expect(await domain.claim(hash, value, message, day())).toBe(1);
  expect(await domain.receipts()).toEqual({ [hash]: { ...value, message } });
  expect(await domain.attempts(day())).toBe(1);
  expect(await customerCampaignDomain(db, "live", "synthetic").receipts()).toEqual({});
});
it("never reclaims pending, rejected or accepted identities, including after idempotency expiry", async () => {
  const value = receipt(),
    hash = digest(value.email);
  await domain.claim(hash, value, message, day());
  expect(await domain.claim(hash, value, message, day())).toBe(0);
  await domain.settle(hash, {
    ...value,
    status: "accepted",
    emailId: "synthetic",
    acceptedAt: new Date().toISOString(),
  });
  expect(
    await domain.claim(hash, { ...value, startedAt: new Date().toISOString() }, message, day()),
  ).toBe(0);
  expect(await domain.attempts(day())).toBe(1);
  const other = receipt(1),
    otherHash = digest(other.email);
  await domain.claim(otherHash, other, message, day());
  await domain.settle(otherHash, { ...other, status: "rejected", error: "Synthetic" });
  expect(await domain.claim(otherHash, other, message, day())).toBe(0);
});
it("permits only one of eight competing claims against the final quota slot", async () => {
  await db
    .insert(s.customerCampaignAttempts)
    .values({ environment: "test", campaign: "synthetic", day: day(), attempts: 74 });
  const outcomes = await Promise.all(
    Array.from({ length: 8 }, (_, index) => {
      const value = receipt(index);
      return domain.claim(digest(value.email), value, message, day());
    }),
  );
  expect(outcomes.filter((v) => v === 1)).toHaveLength(1);
  expect(outcomes.filter((v) => v === -1)).toHaveLength(7);
  expect(await domain.attempts(day())).toBe(75);
  expect(Object.keys(await domain.receipts())).toHaveLength(1);
});
it("does not claim a stale quota day or overwrite a terminal/frozen identity", async () => {
  const value = receipt(),
    hash = digest(value.email);
  expect(await domain.claim(hash, value, message, "2000-01-01")).toBe(-1);
  await domain.claim(hash, value, message, day());
  await expect(
    domain.settle(hash, { ...value, startedAt: "2000-01-01T00:00:00Z", status: "rejected" }),
  ).rejects.toThrow("conflict");
  await domain.settle(hash, {
    ...value,
    status: "accepted",
    emailId: "synthetic",
    acceptedAt: new Date().toISOString(),
  });
  await expect(domain.settle(hash, { ...value, status: "rejected" })).rejects.toThrow("conflict");
  expect((await db.select().from(s.customerCampaignReceipts))[0].message).toEqual(message);
});
it("validates accepted receipts, exact namespaces, hashes and permanent source counters offline", () => {
  const value = {
      ...receipt(),
      status: "accepted",
      emailId: "synthetic",
      acceptedAt: new Date().toISOString(),
    },
    prefix = "smelt:customer-thank-you:v1:test:synthetic",
    hash = digest(value.email),
    rows = [
      {
        key: `${prefix}:recipients`,
        type: "hash",
        logical: [[hash, JSON.stringify(value)]],
        observedAt: new Date().toISOString(),
        expiresAt: null,
        unstable: false,
      },
      {
        key: `${prefix}:attempts:${day()}`,
        type: "string",
        logical: "1",
        observedAt: new Date().toISOString(),
        expiresAt: null,
        unstable: false,
      },
    ] as Snapshot[];
  const plan = planCustomerCampaigns(rows, "archive");
  expect(plan.rejected).toEqual([]);
  expect(plan.records[0].receipts[0].payload).toEqual(value);
  expect(plan.records[0].attempts[0].attempts).toBe(1);
  const changed = structuredClone(rows);
  changed[1].logical = "0";
  expect(planCustomerCampaigns(changed, "archive").rejected).toHaveLength(1);
  changed[0].unstable = true;
  expect(planCustomerCampaigns(changed, "archive").rejected.length).toBeGreaterThan(0);
  changed[0].unstable = false;
  changed[1].logical = "1";
  const reset = { ...value, status: "pending" };
  changed[0].logical = [[hash, JSON.stringify(reset)]];
  expect(planCustomerCampaigns(changed, "archive", plan).rejected).toHaveLength(1);
});

function importSource(status: "pending" | "accepted" = "accepted") {
  const value = {
    ...receipt(),
    status,
    ...(status === "accepted"
      ? { emailId: "synthetic-accepted-id", acceptedAt: new Date().toISOString() }
      : { message }),
  };
  const prefix = "smelt:customer-thank-you:v1:test:synthetic";
  const rows = [
    {
      key: `${prefix}:recipients`,
      type: "hash",
      logical: [[digest(value.email), value]],
      observedAt: new Date().toISOString(),
      expiresAt: null,
      unstable: false,
    },
    {
      key: `${prefix}:attempts:${day()}`,
      type: "string",
      logical: "1",
      observedAt: new Date().toISOString(),
      expiresAt: null,
      unstable: false,
    },
  ] as Snapshot[];
  return { value, rows, plan: planCustomerCampaigns(rows, "synthetic-archive") };
}
it("imports and checkpoints exact accepted receipts/counters without creating send eligibility", async () => {
  const { value, plan } = importSource();
  expect(await applyCustomerCampaignPlan(db, plan)).toEqual({
    inserted: 1,
    checkpointed: 0,
    reconciled: 0,
  });
  expect(await applyCustomerCampaignPlan(db, plan)).toEqual({
    inserted: 0,
    checkpointed: 1,
    reconciled: 0,
  });
  expect(await verifyCustomerCampaignPlan(db, plan)).toMatchObject({
    valid: true,
    receipts: 1,
    counters: 1,
    mismatches: [],
  });
  expect(await domain.receipts()).toEqual({ [digest(value.email)]: value });
  expect(await domain.claim(digest(value.email), receipt(), message, day())).toBe(0);
  expect(await domain.attempts(day())).toBe(1);
});
it("preserves imported pending messages as permanent no-replay guards", async () => {
  const { value, plan } = importSource("pending");
  await applyCustomerCampaignPlan(db, plan);
  expect(await domain.receipts()).toEqual({ [digest(value.email)]: value });
  expect(await domain.claim(digest(value.email), receipt(), message, day())).toBe(0);
  expect(await domain.attempts(day())).toBe(1);
});
it("refuses to bless a stale checkpoint or overwrite new SQL records", async () => {
  const { plan } = importSource();
  await applyCustomerCampaignPlan(db, plan);
  const extra = receipt(1);
  await domain.claim(digest(extra.email), extra, message, day());
  expect((await verifyCustomerCampaignPlan(db, plan)).valid).toBe(false);
  await expect(applyCustomerCampaignPlan(db, plan)).rejects.toThrow();
});
it("reconciles only an exact previous target with monotonic evidence", async () => {
  const { rows, plan } = importSource();
  await applyCustomerCampaignPlan(db, plan);
  rows[1].logical = "2";
  const next = planCustomerCampaigns(rows, "new-archive", plan);
  expect(next.rejected).toEqual([]);
  expect(await applyCustomerCampaignPlan(db, next, plan)).toEqual({
    inserted: 0,
    checkpointed: 0,
    reconciled: 1,
  });
  expect((await verifyCustomerCampaignPlan(db, next)).valid).toBe(true);
  rows[1].logical = "1";
  expect(planCustomerCampaigns(rows, "reset-archive", next).rejected).toHaveLength(1);
});
it("retains the first captured pending message when the legacy terminal payload omits it", async () => {
  const { value, rows, plan } = importSource("pending");
  await applyCustomerCampaignPlan(db, plan);
  const accepted = {
    ...value,
    status: "accepted",
    emailId: "synthetic",
    acceptedAt: new Date().toISOString(),
  };
  delete accepted.message;
  rows[0].logical = [[digest(value.email), accepted]];
  const next = planCustomerCampaigns(rows, "accepted-archive", plan);
  expect(next.rejected).toEqual([]);
  expect(next.records[0].receipts[0].message).toEqual(message);
  expect(next.records[0].receipts[0].payload).toEqual(accepted);
  await applyCustomerCampaignPlan(db, next, plan);
  expect((await verifyCustomerCampaignPlan(db, next)).valid).toBe(true);
  const changed = { ...accepted, references: ["different-order"] };
  rows[0].logical = [[digest(value.email), changed]];
  expect(planCustomerCampaigns(rows, "changed-archive", plan).rejected).toHaveLength(1);
});
