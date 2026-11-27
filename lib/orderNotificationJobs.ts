import { Resend } from "resend";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type * as schema from "./db/schema";
import { orderNotificationDomain, type OrderNotificationJob } from "./db/order-notifications";
import {
  assertOrderNotificationsWritable,
  orderNotificationIdentity,
  orderNotificationsPaused,
  orderNotificationStore,
  sqlOrderNotifications,
} from "./orderNotificationPersistence";
import { ordersPaused } from "./orderPersistence";
import { paystackEnvironment, paystackEventConfig } from "./payments/paystackEventConfig";
import { buildOrderNotificationMessage, validateConfirmedOrder } from "./orderNotificationMessages";
import type { ConfirmedOrder } from "./orderConfirmation";
import type { OrderNotificationAudience } from "./orderNotificationTypes";

export async function queueOrderNotificationJobs(
  order: ConfirmedOrder,
  audiences: OrderNotificationAudience[],
) {
  assertOrderNotificationsWritable();
  if (orderNotificationStore() !== "postgres")
    throw new Error("SQL notifications are not selected.");
  if (ordersPaused()) throw new Error("Order work is paused.");
  const validated = validateConfirmedOrder(order);
  const domain = await sqlOrderNotifications();
  const existing = await domain.receipts(
    audiences.map((audience) => orderNotificationIdentity(validated.reference, audience).id),
  );
  if (existing.some((row) => row.state === "manual_review"))
    throw new Error("order_confirmation_manual_review_required");
  const missing = audiences.filter(
    (audience) =>
      !existing.some(
        (row) => row.id === orderNotificationIdentity(validated.reference, audience).id,
      ),
  );
  if (!missing.length) return { queued: 0 };
  const paidAt = Date.parse(order.paidAt ?? ""),
    age = Date.now() - paidAt;
  if (!Number.isFinite(age) || age < 0) throw new Error("order_confirmation_invalid_paid_at");
  if (age >= 86_400_000) throw new Error("order_confirmation_historical_payment_requires_review");
  const from = process.env.ORDER_FROM_EMAIL;
  if (!from || from.includes("@resend.dev"))
    throw new Error("order_confirmation_missing_resend_configuration");
  const messages = await Promise.all(
    missing.map(async (audience) => ({
      audience,
      message: await buildOrderNotificationMessage(order, audience, from),
    })),
  );
  return domain.enqueue(
    {
      reference: validated.reference,
      amountMinor: order.amount,
      currency: order.currency,
      email: validated.email.toLowerCase(),
    },
    messages,
  );
}

type Delivery = { state: "accepted"; id: string } | { state: "rejected"; retryable: boolean };
type Database = PgDatabase<PgQueryResultHKT, typeof schema>;
export async function processOrderNotificationJobs(
  db: Database,
  environment: "live" | "test",
  send: (job: OrderNotificationJob) => Promise<Delivery>,
  clock?: () => Date,
) {
  const domain = orderNotificationDomain(db, environment, clock),
    started = Date.now();
  const result = { accepted: 0, retried: 0, manualReview: 0, acceptancePersistenceFailed: 0 };
  for (let i = 0; i < 10 && Date.now() - started < 150_000; i++) {
    const job = await domain.claim();
    if (!job) break;
    let delivery: Delivery;
    try {
      delivery = await send(job);
    } catch {
      await domain.failed(job, false, "provider-outcome-unknown");
      result.manualReview++;
      continue;
    }
    if (delivery.state === "accepted") {
      try {
        await domain.accepted(job, delivery.id);
        result.accepted++;
      } catch {
        // Keep the durable sending marker. A later lease expiry holds the job,
        // never re-sends it. Do not pretend the provider and SQL commit atomically.
        result.acceptancePersistenceFailed++;
        break;
      }
    } else {
      const outcome = await domain.failed(
        job,
        delivery.retryable,
        delivery.retryable ? "provider-explicit-rate-rejection" : "provider-explicit-rejection",
      );
      if (outcome === "retry") result.retried++;
      else result.manualReview++;
    }
  }
  return { ...result, states: await domain.counts() };
}

export async function runOrderNotificationJobs() {
  if (
    orderNotificationStore() !== "postgres" ||
    orderNotificationsPaused() ||
    ordersPaused() ||
    paystackEventConfig().paused
  )
    return { skipped: true };
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) throw new Error("Notification provider is not configured.");
  const { postgresStore } = await import("./db/client");
  return processOrderNotificationJobs(postgresStore().db, paystackEnvironment(), async (job) => {
    if (!job.message) throw new Error("Missing frozen message.");
    // The installed SDK forwards these options to fetch. Same /emails payload
    // and idempotency identifier as the original sender, now with a hard timeout.
    const options = { idempotencyKey: job.id, signal: AbortSignal.timeout(15_000) };
    const result = await new Resend(apiKey).post<{ id: string }>("/emails", job.message, options);
    if (typeof result.data?.id === "string" && result.data.id)
      return { state: "accepted", id: result.data.id };
    const status = result.error?.statusCode,
      name = result.error?.name;
    if (status === 429 && ["rate_limit_exceeded", "daily_quota_exceeded"].includes(name ?? ""))
      return { state: "rejected", retryable: true };
    if (
      typeof status === "number" &&
      status >= 400 &&
      status < 500 &&
      status !== 408 &&
      status !== 409
    )
      return { state: "rejected", retryable: false };
    // Timeouts, missing IDs, 5xx and idempotency conflicts remain manual cases.
    throw new Error("Ambiguous notification provider outcome.");
  });
}
