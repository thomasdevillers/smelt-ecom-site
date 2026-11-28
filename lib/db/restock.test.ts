import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import * as s from "./schema";
import * as module from "./restock";
import { restockDomain } from "./restock";
import { processRestockConfirmations, runRestockConfirmations } from "../restockConfirmationJobs";
import { restockConfirmationId, restockStore } from "../restockPersistence";
import {
  signupEmailRestock,
  listEmailRestock,
  confirmEmailRestock,
  updateEmailRestock,
  type EmailRestockSignup,
} from "../restockEmail";
import { signupRestock, listRestock, updateRestock } from "../restock";
import { digest } from "../admin/store";
const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  eval: vi.fn(),
  hgetall: vi.fn(),
  stock: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("./client", () => ({ postgresStore: () => ({ db }) }));
vi.mock("../admin/store", async (original) => ({
  ...(await original<typeof import("../admin/store")>()),
  adminStore: () => ({ eval: mocks.eval, hgetall: mocks.hgetall }),
}));
vi.mock("../inventory/purchaseStore", () => ({ getAvailability: mocks.stock }));
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: mocks.send };
  },
}));
const client = new PGlite({ extensions: { pg_trgm } }),
  db = drizzle(client, { schema: s });
const key = "smelt:restock-email:v1:test",
  whatsappKey = "smelt:restock:v1:test:synthetic-batch";
let now: string;
const email = "synthetic@example.invalid",
  id = digest(`${email}:1:0`);
const row = (): EmailRestockSignup => ({
  id,
  email,
  quantities: { green: 1, cream: 0 },
  waitingColours: ["green"],
  createdAt: now,
  notifiedAt: null,
  consent: "Original consent",
  confirmation: null,
});
const message = () => ({
  from: "sender@example.invalid",
  to: email,
  replyTo: "hello@saunahat.co.za",
  subject: "Frozen",
  text: "Original frozen body",
  html: "<p>Original frozen body</p>",
});
const domain = () => restockDomain(db, "test", () => new Date(now));
beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
}, 30000);
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  await client.exec("truncate environments cascade");
  now = new Date().toISOString();
  vi.stubEnv("RESTOCK_STORE", "postgres");
  vi.stubEnv("RESTOCK_PAUSED", "false");
  vi.stubEnv("PAYSTACK_SECRET_KEY", "sk_test_synthetic");
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv("RESEND_API_KEY", "synthetic");
  vi.stubEnv("ORDER_FROM_EMAIL", "sender@example.invalid");
  mocks.eval.mockResolvedValue(1);
  mocks.stock.mockResolvedValue({ green: 0, cream: 0 });
  mocks.send.mockResolvedValue({ data: { id: "synthetic-provider" }, error: null });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
describe("SQL restock requests and durable confirmations", () => {
  it("commits the signup and frozen confirmation job together", async () => {
    await domain().save(key, "email", row(), message());
    const stored = (await domain().get(key, id)) as EmailRestockSignup;
    expect(stored.confirmation).toMatchObject({
      status: "pending",
      startedAt: Date.parse(now),
      message: message(),
    });
    const job = (await db.select().from(s.restockConfirmationJobs))[0];
    expect(job.id).toBe(restockConfirmationId("test", id, now));
    expect(job.state).toBe("queued");
    await db.delete(s.restockConfirmationJobs);
    await db.delete(s.restockRequests);
    await expect(
      domain().save(key, "email", row(), { ...message(), to: "wrong@example.invalid" }),
    ).rejects.toThrow("invalid_message");
    expect(await domain().list(key)).toEqual([]);
    expect(await db.select().from(s.restockConfirmationJobs)).toEqual([]);
  });
  it("serializes concurrent signups and retains the first message and creation time", async () => {
    await Promise.all([
      domain().save(key, "email", row(), message()),
      domain().save(key, "email", row(), { ...message(), text: "Must not replace" }),
    ]);
    expect(await db.select().from(s.restockRequests)).toHaveLength(1);
    const [job] = await db.select().from(s.restockConfirmationJobs);
    expect(job.message?.text).toBe("Original frozen body");
    expect(Date.parse(job.deadlineAt!) - Date.parse(job.firstAttemptAt!)).toBe(23 * 3600000);
  });
  it("keeps provider acceptance and the admin receipt in a single transaction", async () => {
    await domain().save(key, "email", row(), message());
    const job = (await domain().claim())!;
    await domain().accepted(job, "original-provider");
    await domain().accepted(job, "original-provider");
    expect(await domain().receipt(job.id)).toMatchObject({
      state: "accepted",
      providerId: "original-provider",
      message: null,
    });
    expect(((await domain().get(key, id)) as EmailRestockSignup).confirmation).toMatchObject({
      status: "accepted",
      id: "original-provider",
    });
    expect(await domain().claim()).toBeNull();
  });
  it("holds ambiguous network outcomes and expires dead sending leases without replay", async () => {
    await domain().save(key, "email", row(), message());
    const send = vi.fn().mockRejectedValue(new Error("Unknown provider outcome"));
    await processRestockConfirmations(db, "test", send, undefined, () => new Date(now));
    await processRestockConfirmations(db, "test", send, undefined, () => new Date(now));
    expect(send).toHaveBeenCalledOnce();
    expect((await db.select().from(s.restockConfirmationJobs))[0].state).toBe("manual_review");
    await db.delete(s.restockConfirmationJobs);
    await db.delete(s.restockRequests);
    await domain().save(key, "email", row(), message());
    await domain().claim();
    now = new Date(Date.parse(now) + 121000).toISOString();
    expect(await domain().claim()).toBeNull();
    expect((await db.select().from(s.restockConfirmationJobs))[0].reason).toBe(
      "expired-lease-outcome-unknown",
    );
  });
  it("cannot re-send acceptance after a persistence failure", async () => {
    await domain().save(key, "email", row(), message());
    const original = module.restockDomain;
    const spy = vi.spyOn(module, "restockDomain").mockImplementation((...args) => ({
      ...original(...args),
      accepted: async () => {
        throw new Error("Synthetic SQL outage after acceptance");
      },
    }));
    const send = vi.fn().mockResolvedValue({ state: "accepted", id: "provider-accepted" });
    expect(
      await processRestockConfirmations(db, "test", send, undefined, () => new Date(now)),
    ).toMatchObject({ acceptancePersistenceFailed: 1 });
    spy.mockRestore();
    now = new Date(Date.parse(now) + 121000).toISOString();
    await processRestockConfirmations(db, "test", send, undefined, () => new Date(now));
    expect(send).toHaveBeenCalledOnce();
  });
  it("retries explicit rate rejection without resetting the original window/body", async () => {
    await domain().save(key, "email", row(), message());
    const job = (await domain().claim())!;
    expect(await domain().failed(job, true, "explicit-rate-rejection")).toBe("retry");
    expect(await domain().claim()).toBeNull();
    now = new Date(Date.parse(now) + 61000).toISOString();
    const retried = (await domain().claim())!;
    expect(retried.message).toEqual(job.message);
    expect(retried.deadlineAt).toBe(job.deadlineAt);
    await domain().failed(retried, true, "explicit-rate-rejection");
    now = new Date(Date.parse(job.deadlineAt!)).toISOString();
    expect(await domain().claim()).toBeNull();
    expect((await domain().receipt(job.id))?.state).toBe("manual_review");
  });
  it("removal cancels queued work and retains non-actionable permanent identities", async () => {
    await domain().save(key, "email", row(), message());
    const [job] = await db.select().from(s.restockConfirmationJobs);
    await domain().update(key, id, "remove");
    expect(await domain().get(key, id)).toBeNull();
    expect(await domain().receipt(job.id)).toMatchObject({
      state: "manual_review",
      signupId: null,
      message: null,
      reason: "signup-removed",
    });
    expect(await domain().claim()).toBeNull();
    now = new Date(Date.parse(now) + 1000).toISOString();
    await domain().save(key, "email", row(), message());
    expect(await db.select().from(s.restockConfirmationJobs)).toHaveLength(2);
  });
  it("preserves WhatsApp list-level expiry: duplicates do not restart the clock", async () => {
    const phone = {
      id: digest("green:27821234567"),
      colour: "green" as const,
      phone: "27821234567",
      createdAt: now,
      notifiedAt: null,
      consent: "Original",
    };
    await domain().save(whatsappKey, "whatsapp", phone);
    const first = (await db.select().from(s.restockLists))[0].expiresAt!;
    now = new Date(Date.parse(now) + 3600000).toISOString();
    await domain().save(whatsappKey, "whatsapp", { ...phone, createdAt: now });
    expect((await db.select().from(s.restockLists))[0].expiresAt).toBe(first);
    now = new Date(Date.parse(first)).toISOString();
    expect(await domain().list(whatsappKey)).toEqual([]);
    await domain().save(whatsappKey, "whatsapp", { ...phone, createdAt: now });
    expect(await domain().list(whatsappKey)).toHaveLength(1);
    expect(await restockDomain(db, "live").list(whatsappKey)).toEqual([]);
  });
  it("rejects invalid SQL identities, absent acceptance IDs and broken retry windows", async () => {
    await domain().save(key, "email", row(), message());
    await expect(
      db.update(s.restockConfirmationJobs).set({ state: "accepted", providerId: null }),
    ).rejects.toThrow();
    await expect(db.update(s.restockConfirmationJobs).set({ deadlineAt: null })).rejects.toThrow();
    await expect(db.update(s.restockConfirmationJobs).set({ id: "wrong-key" })).rejects.toThrow();
  });
});
describe("restock SQL routing and provider boundary", () => {
  it("durably queues a new confirmation through a temporary missing provider key", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    expect(
      await signupEmailRestock(
        { email, quantities: { green: 1, cream: 0 }, consent: true },
        "synthetic-ip",
      ),
    ).toEqual({ saved: true, confirmationSent: false });
    expect((await db.select().from(s.restockConfirmationJobs))[0].state).toBe("queued");
    expect(mocks.send).not.toHaveBeenCalled();
    vi.stubEnv("RESEND_API_KEY", "synthetic");
    expect(await runRestockConfirmations()).toMatchObject({ accepted: 1 });
  });
  it("keeps rate limits on Redis, but business writes/reads and deduplication on SQL", async () => {
    expect(
      await signupEmailRestock(
        { email, quantities: { green: 1, cream: 0 }, consent: true },
        "synthetic-ip",
      ),
    ).toEqual({ saved: true, confirmationSent: true });
    expect(await confirmEmailRestock(id)).toBe(true);
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.send.mock.calls[0][1]).toMatchObject({
      idempotencyKey: expect.stringMatching(/^restock-confirmation\/test\//),
      signal: expect.any(AbortSignal),
    });
    expect(await listEmailRestock()).toMatchObject([{ id, confirmation: { status: "accepted" } }]);
    expect(mocks.hgetall).not.toHaveBeenCalled();
    mocks.stock.mockResolvedValue({ green: 1, cream: 0 });
    await updateEmailRestock(id, "notified");
    expect((await listEmailRestock())[0].notifiedAt).not.toBeNull();
    await updateEmailRestock(id, "remove");
    expect(await listEmailRestock()).toEqual([]);
  });
  it("shows held provider outcomes as review immediately without frozen-message disclosure", async () => {
    mocks.send.mockRejectedValue(new Error("Synthetic timeout"));
    expect(
      await signupEmailRestock(
        { email, quantities: { green: 1, cream: 0 }, consent: true },
        "synthetic-ip",
      ),
    ).toEqual({ saved: true, confirmationSent: false });
    const [result] = await listEmailRestock();
    expect(result.confirmation).toEqual({ status: "review" });
    expect(result.confirmation).not.toHaveProperty("message");
    expect(await confirmEmailRestock(id)).toBe(false);
    expect(mocks.send).toHaveBeenCalledOnce();
  });
  it("keeps exact WhatsApp IDs and normal admin updates without Redis business access", async () => {
    await signupRestock({ colour: "green", phone: "0821234567", consent: true }, "synthetic-ip");
    const [result] = await listRestock();
    expect(result.id).toBe(digest("green:27821234567"));
    expect(result.whatsappUrl).toContain("https://wa.me/27821234567");
    await updateRestock(result.id, "notified");
    expect((await listRestock())[0].notifiedAt).not.toBeNull();
    await updateRestock(result.id, "remove");
    expect(await listRestock()).toEqual([]);
    expect(mocks.hgetall).not.toHaveBeenCalled();
  });
  it("fails closed for pauses, malformed selectors and production previews", async () => {
    vi.stubEnv("RESTOCK_PAUSED", "true");
    await expect(
      signupEmailRestock(
        { email, quantities: { green: 1, cream: 0 }, consent: true },
        "synthetic-ip",
      ),
    ).rejects.toThrow("paused");
    expect(await runRestockConfirmations()).toEqual({ skipped: true });
    expect(mocks.eval).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    vi.stubEnv("RESTOCK_PAUSED", "typo");
    await expect(runRestockConfirmations()).rejects.toThrow("invalid");
    vi.stubEnv("VERCEL_ENV", "preview");
    expect(() => restockStore()).toThrow("previews");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("RESTOCK_STORE", "typo");
    expect(() => restockStore()).toThrow("invalid");
  });
  it("only reschedules known explicit provider rejection, not HTTP 5xx", async () => {
    await domain().save(key, "email", row(), message());
    mocks.send.mockResolvedValueOnce({
      data: null,
      error: { statusCode: 429, name: "rate_limit_exceeded" },
    });
    expect(await runRestockConfirmations()).toMatchObject({ retried: 1 });
    const [job] = await db.select().from(s.restockConfirmationJobs);
    await db
      .update(s.restockConfirmationJobs)
      .set({ availableAt: now })
      .where(eq(s.restockConfirmationJobs.id, job.id));
    mocks.send.mockResolvedValueOnce({
      data: null,
      error: { statusCode: 500, name: "application_error" },
    });
    expect(await runRestockConfirmations()).toMatchObject({ manualReview: 1 });
  });
});
