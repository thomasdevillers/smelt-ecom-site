import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "./schema";
import { emailAuditDomain } from "./email-audit";
import { assertEmailAuditWritable, emailAuditStore } from "../emailAuditPersistence";
const client = new PGlite({ extensions: { pg_trgm } }),
  db = drizzle(client, { schema: s });
const report = () => ({
  ranAt: "2026-11-27T12:00:00.000Z",
  checked: 2,
  issues: [
    {
      reference: "synthetic-one",
      createdAt: "2026-11-01T12:00:00Z",
      green: 1,
      cream: 0,
      customer: "missing" as const,
      owner: null,
    },
    {
      reference: "synthetic-two",
      createdAt: "2026-11-01T12:00:00Z",
      green: 0,
      cream: 1,
      customer: "pending" as const,
      owner: "accepted" as const,
    },
  ],
});
beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
}, 30000);
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  await client.exec("truncate environments cascade");
});
afterEach(() => {
  vi.unstubAllEnvs();
});
describe("SQL email audit history", () => {
  it("preserves the exact report and namespace without creating receipt/send work", async () => {
    const domain = emailAuditDomain(db, "live");
    expect(await domain.get()).toBeNull();
    await domain.save(report());
    expect(await domain.get()).toEqual(report());
    expect(await emailAuditDomain(db, "test").get()).toBeNull();
    expect(await db.select().from(s.orderNotificationJobs)).toEqual([]);
  });
  it("keeps the first handled time and filters only that environment", async () => {
    const domain = emailAuditDomain(db, "live");
    await domain.save(report());
    await emailAuditDomain(db, "test").save(report());
    await Promise.all([
      domain.handled("synthetic-one", "2026-11-27T12:01:00Z"),
      domain.handled("synthetic-one", "2026-11-27T12:02:00Z"),
    ]);
    expect((await domain.get())?.issues).toHaveLength(1);
    expect((await emailAuditDomain(db, "test").get())?.issues).toHaveLength(2);
    const first = await domain.resolution("synthetic-one");
    await domain.handled("synthetic-one", "2026-11-28T12:00:00Z");
    expect(await domain.resolution("synthetic-one")).toEqual(first);
  });
  it("cannot replace a newer report with a slow older run", async () => {
    const domain = emailAuditDomain(db, "live");
    const newer = { ...report(), ranAt: "2026-11-28T12:00:00.000Z", checked: 3 };
    await domain.save(newer);
    await domain.save(report());
    expect(await domain.get()).toEqual(newer);
  });
  it("fails closed for preview access, malformed selectors and paused mutations", () => {
    expect(emailAuditStore({})).toBe("redis");
    expect(() => emailAuditStore({ EMAIL_AUDIT_STORE: "typo" })).toThrow("invalid");
    expect(() => emailAuditStore({ EMAIL_AUDIT_STORE: "postgres", VERCEL_ENV: "preview" })).toThrow(
      "previews",
    );
    vi.stubEnv("EMAIL_AUDIT_STORE", "postgres");
    vi.stubEnv("PAYSTACK_SECRET_KEY", "sk_test_synthetic");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("EMAIL_AUDIT_PAUSED", "true");
    expect(() => assertEmailAuditWritable()).toThrow("paused");
    vi.stubEnv("EMAIL_AUDIT_PAUSED", "typo");
    expect(() => assertEmailAuditWritable()).toThrow("invalid");
  });
});
