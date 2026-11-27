import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import * as s from "./schema";
import * as notificationModule from "./order-notifications";
import { orderNotificationDomain } from "./order-notifications";
import { savePaymentObservation } from "./payment-observations";
import { orderNotificationIdentity, orderNotificationStore } from "../orderNotificationPersistence";
import { processOrderNotificationJobs, runOrderNotificationJobs } from "../orderNotificationJobs";
import { sendOrderConfirmation, sendOrderNotifications } from "../orderConfirmation";
import { paidCheckoutTotal } from "../checkout/checkoutShared";
import { STOCK_PRICING_VERSION } from "../pricing";
import type { OrderNotificationMessage } from "../orderNotificationTypes";

const mocks = vi.hoisted(() => ({ post: vi.fn(), redis: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("./client", () => ({ postgresStore: () => ({ db }) }));
vi.mock("../inventory/purchaseStore", () => ({
  resolvePurchasePreorder: async (_ref: string, value: unknown) => value,
}));
vi.mock("@upstash/redis", () => ({
  Redis: class {
    constructor() {
      mocks.redis();
      throw new Error("Redis receipt access forbidden");
    }
  },
}));
vi.mock("resend", () => ({
  Resend: class {
    post = mocks.post;
  },
}));

const client = new PGlite({ extensions: { pg_trgm } }),
  db = drizzle(client, { schema: s });
let now: string;
const email = "synthetic@example.invalid",
  reference = "synthetic-order";
const cart = { green: 1, cream: 0 };
const amount = paidCheckoutTotal(cart, "aramex", 0, 450, STOCK_PRICING_VERSION) * 100;
const context = () => ({ reference, amountMinor: amount, currency: "ZAR", email });
const order = () => ({
  reference,
  amount,
  currency: "ZAR",
  email,
  cart,
  unitPrice: 450,
  pricingVersion: STOCK_PRICING_VERSION,
  paidAt: now,
});
const message = (to = email): OrderNotificationMessage => ({
  from: "sender@example.invalid",
  to,
  subject: "Frozen subject",
  text: "Frozen body",
  html: "<p>Frozen body</p>",
});
const messages = () => [
  { audience: "customer" as const, message: message() },
  { audience: "owner" as const, message: message("owner@example.invalid") },
];
const domain = () => orderNotificationDomain(db, "test", () => new Date(now));
beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
}, 30_000);
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  await client.exec("truncate environments cascade");
  now = new Date().toISOString();
  vi.stubEnv("ORDER_STORE", "postgres");
  vi.stubEnv("ORDER_PAUSED", "false");
  vi.stubEnv("PAYSTACK_EVENT_STORE", "postgres");
  vi.stubEnv("PAYSTACK_EVENT_PAUSED", "false");
  vi.stubEnv("ORDER_NOTIFICATION_STORE", "postgres");
  vi.stubEnv("ORDER_NOTIFICATIONS_PAUSED", "false");
  vi.stubEnv("PAYSTACK_SECRET_KEY", "sk_test_synthetic");
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv("RESEND_API_KEY", "synthetic");
  vi.stubEnv("ORDER_FROM_EMAIL", "sender@example.invalid");
  await savePaymentObservation(
    db,
    "test",
    reference,
    {
      id: 1,
      reference,
      domain: "test",
      status: "success",
      amount,
      currency: "ZAR",
      created_at: now,
      paid_at: now,
      customer: { id: 1, email },
      metadata: { cart, unitPrice: 450, pricingVersion: STOCK_PRICING_VERSION },
    },
    now,
  );
  mocks.post.mockResolvedValue({ data: { id: "synthetic-provider-id" }, error: null });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("durable per-recipient order notification outbox", () => {
  it("commits both recipient jobs and the order workflow timestamp together", async () => {
    expect(await domain().enqueue(context(), messages())).toEqual({ queued: 2 });
    expect(await domain().enqueue(context(), messages())).toEqual({ queued: 0 });
    expect(await db.select().from(s.orderNotificationJobs)).toHaveLength(2);
    expect((await db.select().from(s.orders))[0].notificationRequestedAt).not.toBeNull();
  });
  it("rolls back all jobs and business workflow state if either recipient cannot be queued", async () => {
    const invalid = messages();
    invalid[1].message.to = "";
    await expect(domain().enqueue(context(), invalid)).rejects.toThrow("invalid_message");
    expect(await db.select().from(s.orderNotificationJobs)).toHaveLength(0);
    expect((await db.select().from(s.orders))[0].notificationRequestedAt).toBeNull();
  });
  it("keeps the first frozen body and exact legacy idempotency key", async () => {
    await domain().enqueue(context(), messages());
    const changed = messages();
    changed[0].message.text = "Must not replace";
    await domain().enqueue(context(), changed);
    const job = (await domain().receipts([orderNotificationIdentity(reference, "customer").id]))[0];
    expect(job.id).toBe(orderNotificationIdentity(reference, "customer").id);
    expect(job.message?.text).toBe("Frozen body");
    expect(new Date(job.deadlineAt!).getTime() - new Date(job.firstAttemptAt!).getTime()).toBe(
      23 * 3600000,
    );
  });
  it("serializes competing enqueues and gives workers distinct recipient leases", async () => {
    await Promise.all([
      domain().enqueue(context(), messages()),
      domain().enqueue(context(), messages()),
    ]);
    const [a, b] = await Promise.all([domain().claim(), domain().claim()]);
    expect(a?.id).not.toBe(b?.id);
    expect(await domain().claim()).toBeNull();
    expect(await db.select().from(s.orderNotificationJobs)).toHaveLength(2);
  });
  it("accepted receipts are permanent and independent for customer/owner", async () => {
    await domain().enqueue(context(), messages());
    const job = (await domain().claim())!;
    await domain().accepted(job, "accepted-original");
    await domain().accepted(job, "accepted-original");
    expect((await domain().receipts([job.id]))[0]).toMatchObject({
      state: "accepted",
      providerId: "accepted-original",
      message: null,
    });
    expect((await domain().claim())?.id).not.toBe(job.id);
  });
  it("provider acceptance followed by SQL persistence failure cannot become another send", async () => {
    await domain().enqueue(context(), [messages()[0]]);
    const original = notificationModule.orderNotificationDomain;
    const spy = vi
      .spyOn(notificationModule, "orderNotificationDomain")
      .mockImplementation((...args) => ({
        ...original(...args),
        accepted: async () => {
          throw new Error("Synthetic persistence outage");
        },
      }));
    const send = vi.fn().mockResolvedValue({ state: "accepted", id: "provider-accepted" });
    const result = await processOrderNotificationJobs(db, "test", send, () => new Date(now));
    expect(result.acceptancePersistenceFailed).toBe(1);
    expect((await db.select().from(s.orderNotificationJobs))[0].state).toBe("sending");
    spy.mockRestore();
    now = new Date(Date.parse(now) + 121000).toISOString();
    await processOrderNotificationJobs(db, "test", send, () => new Date(now));
    expect(send).toHaveBeenCalledOnce();
    expect((await db.select().from(s.orderNotificationJobs))[0]).toMatchObject({
      state: "manual_review",
      reason: "expired-lease-outcome-unknown",
    });
  });
  it("holds ambiguous provider outcomes instead of retrying them", async () => {
    await domain().enqueue(context(), [messages()[0]]);
    const send = vi.fn().mockRejectedValue(new Error("Timeout after possible acceptance"));
    await processOrderNotificationJobs(db, "test", send, () => new Date(now));
    await processOrderNotificationJobs(db, "test", send, () => new Date(now));
    expect(send).toHaveBeenCalledOnce();
    expect((await db.select().from(s.orderNotificationJobs))[0].state).toBe("manual_review");
  });
  it("retries only explicit rejections without extending the original deadline/body", async () => {
    await domain().enqueue(context(), [messages()[0]]);
    const job = (await domain().claim())!;
    expect(await domain().failed(job, true, "provider-explicit-rate-rejection")).toBe("retry");
    expect(await domain().claim()).toBeNull();
    now = new Date(Date.parse(now) + 61000).toISOString();
    const retried = (await domain().claim())!;
    expect(retried.attempts).toBe(2);
    expect(retried.message).toEqual(job.message);
    expect(retried.firstAttemptAt).toBe(job.firstAttemptAt);
    expect(retried.deadlineAt).toBe(job.deadlineAt);
  });
  it("never sends after the original retry deadline or after a payment review flag", async () => {
    await domain().enqueue(context(), [messages()[0]]);
    now = new Date(Date.parse(now) + 23 * 3600000).toISOString();
    expect(await domain().claim()).toBeNull();
    expect((await db.select().from(s.orderNotificationJobs))[0].reason).toBe(
      "original-retry-window-expired",
    );
    await db.delete(s.orderNotificationJobs);
    now = new Date().toISOString();
    await domain().enqueue(context(), [messages()[0]]);
    await db.update(s.orders).set({ paymentReview: "refund" });
    expect(await domain().claim()).toBeNull();
    expect((await db.select().from(s.orderNotificationJobs))[0].state).toBe("manual_review");
  });
  it("SQL guards reject empty accepted IDs, reset deadlines and changed source identities", async () => {
    await domain().enqueue(context(), [messages()[0]]);
    await expect(
      db.update(s.orderNotificationJobs).set({ state: "accepted", providerId: null }),
    ).rejects.toThrow();
    await expect(db.update(s.orderNotificationJobs).set({ deadlineAt: null })).rejects.toThrow();
    await expect(
      db.update(s.orderNotificationJobs).set({ sourceKey: "not-the-original-key" }),
    ).rejects.toThrow();
  });
  it("admin listing never exposes frozen messages or raw source records", async () => {
    await domain().enqueue(context(), messages());
    const page = await domain().page(1, "queued");
    expect(page.total).toBe(2);
    expect(page.jobs[0]).not.toHaveProperty("message");
    expect(page.jobs[0]).not.toHaveProperty("sourcePayload");
    expect(page.jobs[0]).not.toHaveProperty("leaseToken");
  });
  it("isolates live/test keys and refuses mismatched payment identity", async () => {
    await expect(
      domain().enqueue({ ...context(), amountMinor: amount + 1 }, messages()),
    ).rejects.toThrow("payment_state");
    await domain().enqueue(context(), messages());
    expect(
      await orderNotificationDomain(db, "live").receipts([
        orderNotificationIdentity(reference, "customer").id,
      ]),
    ).toEqual([]);
  });
});

describe("order notification entry points and provider adapter", () => {
  it("queues the customer/owner pair without Redis reads or immediate provider sends", async () => {
    await sendOrderNotifications(order());
    await sendOrderNotifications(order());
    expect(await db.select().from(s.orderNotificationJobs)).toHaveLength(2);
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.redis).not.toHaveBeenCalled();
    const result = await runOrderNotificationJobs();
    expect(result).toMatchObject({ accepted: 2, acceptancePersistenceFailed: 0 });
    expect(mocks.post).toHaveBeenCalledTimes(2);
    expect(mocks.post.mock.calls[0][0]).toBe("/emails");
    expect(mocks.post.mock.calls[0][2]).toMatchObject({
      idempotencyKey: expect.stringMatching(/^(order-confirmation|owner-order)\//),
      signal: expect.any(AbortSignal),
    });
    await sendOrderConfirmation(order());
    expect(await runOrderNotificationJobs()).toMatchObject({ accepted: 0 });
  });
  it("holds timeouts/5xx while rescheduling only known explicit rate rejections", async () => {
    await sendOrderConfirmation(order());
    mocks.post.mockResolvedValueOnce({
      data: null,
      error: { name: "rate_limit_exceeded", statusCode: 429 },
    });
    expect(await runOrderNotificationJobs()).toMatchObject({ retried: 1 });
    const [job] = await db.select().from(s.orderNotificationJobs);
    await db
      .update(s.orderNotificationJobs)
      .set({ availableAt: now })
      .where(eq(s.orderNotificationJobs.id, job.id));
    mocks.post.mockResolvedValueOnce({
      data: null,
      error: { name: "application_error", statusCode: 500 },
    });
    expect(await runOrderNotificationJobs()).toMatchObject({ manualReview: 1 });
    expect(mocks.post).toHaveBeenCalledTimes(2);
  });
  it("fails closed on previews, invalid selectors and domain/financial pauses", async () => {
    vi.stubEnv("ORDER_NOTIFICATIONS_PAUSED", "true");
    await expect(sendOrderNotifications(order())).rejects.toThrow("paused");
    expect(await runOrderNotificationJobs()).toEqual({ skipped: true });
    vi.stubEnv("ORDER_NOTIFICATIONS_PAUSED", "typo");
    await expect(runOrderNotificationJobs()).rejects.toThrow();
    vi.stubEnv("ORDER_NOTIFICATIONS_PAUSED", "false");
    vi.stubEnv("ORDER_PAUSED", "true");
    await expect(sendOrderNotifications(order())).rejects.toThrow("paused");
    vi.stubEnv("ORDER_PAUSED", "false");
    vi.stubEnv("VERCEL_ENV", "preview");
    expect(() => orderNotificationStore()).toThrow("previews");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("ORDER_NOTIFICATION_STORE", "typo");
    expect(() => orderNotificationStore()).toThrow("invalid");
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.redis).not.toHaveBeenCalled();
  });
});
