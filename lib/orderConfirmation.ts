import { createHash } from "node:crypto";
import { Redis } from "@upstash/redis";
import { Resend } from "resend";
import { buildOrderNotificationMessage, validateConfirmedOrder } from "./orderNotificationMessages";
import {
  assertOrderNotificationsWritable,
  orderNotificationStore,
} from "./orderNotificationPersistence";

export interface ConfirmedOrder {
  reference: string;
  customerName?: unknown;
  paidAt?: string | null;
  email: string;
  amount: number; // Paystack-confirmed cents
  currency: string;
  cart: unknown;
  address?: unknown;
  shippingMethod?: unknown;
  preorder?: unknown;
  voucher?: unknown;
  unitPrice?: unknown;
  pricingVersion?: unknown;
  attribution?: unknown;
}

type Message = {
  from: string;
  to: string;
  cc?: string;
  subject: string;
  html: string;
  text: string;
};
type Receipt =
  { status: "accepted"; id: string } | { status: "pending"; startedAt: number; message: Message };
// Keep the first payload unchanged across concurrent callbacks, deployments, and retries.
export const PREPARE_CONFIRMATION = `
redis.call('SET', KEYS[1], ARGV[1], 'NX')
return redis.call('GET', KEYS[1])`;
const RETRY_WINDOW = 23 * 60 * 60 * 1000;
// Missing email receipts are not evidence of a new payment. Historical orders
// may predate a notification type; backfilling them requires manual reconciliation.
const FIRST_NOTIFICATION_WINDOW = 24 * 60 * 60 * 1000;

/** Call only after authenticated payment success and amount reconciliation. */
async function sendOrderEmail(
  order: ConfirmedOrder,
  audience: "customer" | "owner",
): Promise<void> {
  assertOrderNotificationsWritable();
  if (orderNotificationStore() === "postgres") {
    const { queueOrderNotificationJobs } = await import("./orderNotificationJobs");
    await queueOrderNotificationJobs(order, [audience]);
    return;
  }
  const { reference } = validateConfirmedOrder(order);
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
    throw new Error("order_confirmation_missing_redis_configuration");
  }
  const db = new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
    retry: { retries: 0 },
    signal: () => AbortSignal.timeout(10_000),
  });
  const hash = createHash("sha256").update(reference).digest("hex");
  const family = audience === "owner" ? "owner-order" : "order-confirmation";
  const key = `smelt:${family}:v1:${hash}`;
  let receipt = await db.get<Receipt>(key);
  if (receipt?.status === "accepted") return;
  if (!receipt) {
    const paidAt = typeof order.paidAt === "string" ? Date.parse(order.paidAt) : NaN;
    const paymentAge = Date.now() - paidAt;
    if (!Number.isFinite(paidAt) || paymentAge < 0) {
      throw new Error("order_confirmation_invalid_paid_at");
    }
    if (paymentAge >= FIRST_NOTIFICATION_WINDOW) {
      console.warn("Historical order email skipped; manual reconciliation required", {
        audience,
        reference,
        paidAt: order.paidAt,
      });
      return;
    }
  }
  // Existing pending attempts still use their frozen payload and original retry
  // window, even when the payment has since aged beyond the first-send window.
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.ORDER_FROM_EMAIL;
  if (!apiKey || !from || from.includes("@resend.dev"))
    throw new Error("order_confirmation_missing_resend_configuration");
  if (!receipt) {
    const message = await buildOrderNotificationMessage(order, audience, from);
    receipt = await db.eval<unknown[], Receipt>(
      PREPARE_CONFIRMATION,
      [key],
      [
        JSON.stringify({
          status: "pending",
          startedAt: Date.now(),
          message,
        }),
      ],
    );
  }
  if (receipt.status === "accepted") return;
  if (!Number.isFinite(receipt.startedAt) || Date.now() - receipt.startedAt >= RETRY_WINDOW) {
    // Resend forgets idempotency keys after 24h. Never risk a duplicate after an ambiguous send.
    throw new Error("order_confirmation_manual_review_required");
  }
  const result = await new Resend(apiKey).emails.send(receipt.message, {
    idempotencyKey: `${family}/${hash}`,
  });
  if (result.error || !result.data?.id) throw new Error("order_confirmation_resend_not_accepted");
  // No TTL: late webhook replays must not recreate previously accepted confirmations.
  // Drop customer/address/message data once Resend has accepted the email.
  await db.set(key, { status: "accepted", id: result.data.id } satisfies Receipt);
  console.log("Order email accepted", { audience, receipt: hash, emailId: result.data.id });
}

export async function sendOrderConfirmation(order: ConfirmedOrder): Promise<void> {
  await sendOrderEmail(order, "customer");
}

export async function sendOwnerOrderNotification(order: ConfirmedOrder): Promise<void> {
  await sendOrderEmail(order, "owner");
}

// Attempt both independently; the webhook retries if either email is pending.
// Each recipient has a separate permanent receipt, so retries cannot resend the other.
export async function sendOrderNotifications(order: ConfirmedOrder): Promise<void> {
  assertOrderNotificationsWritable();
  if (orderNotificationStore() === "postgres") {
    const { queueOrderNotificationJobs } = await import("./orderNotificationJobs");
    await queueOrderNotificationJobs(order, ["customer", "owner"]);
    return;
  }
  const results = await Promise.allSettled([
    sendOrderConfirmation(order),
    sendOwnerOrderNotification(order),
  ]);
  const failed = results.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
}

/** Checkout fallback: an email failure must not turn a paid order into a failed payment. */
export async function tryOrderConfirmation(order: ConfirmedOrder): Promise<void> {
  try {
    await sendOrderNotifications(order);
  } catch (error) {
    logOrderConfirmationFailure(order.reference, error);
  }
}

export function logOrderConfirmationFailure(reference: string, error: unknown) {
  const code =
    error instanceof Error && error.message.startsWith("order_confirmation_")
      ? error.message
      : "order_confirmation_provider_or_storage_error";
  console.error("Order confirmation pending; webhook retry or manual review required", {
    reference,
    code,
  });
}
