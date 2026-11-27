import { AdminError } from "./admin/store";
import { createHash } from "node:crypto";
import { paystackEnvironment } from "./payments/paystackEventConfig";
import type { OrderNotificationAudience } from "./orderNotificationTypes";
import { ordersPaused } from "./orderPersistence";

export function orderNotificationIdentity(reference: string, audience: OrderNotificationAudience) {
  const hash = createHash("sha256").update(reference).digest("hex");
  const family = audience === "customer" ? "order-confirmation" : "owner-order";
  return { id: `${family}/${hash}`, sourceKey: `smelt:${family}:v1:${hash}`, audience };
}

export function orderNotificationStore(
  env: Record<string, string | undefined> = process.env,
): "redis" | "postgres" {
  const value = env.ORDER_NOTIFICATION_STORE || "redis";
  if (!["redis", "postgres"].includes(value))
    throw new AdminError("Notification storage configuration is invalid.", 503);
  if (value === "postgres") {
    if (env.VERCEL_ENV && env.VERCEL_ENV !== "production")
      throw new AdminError("Notification SQL access is disabled in previews.", 503);
    if (env.ORDER_STORE !== "postgres" || env.PAYSTACK_EVENT_STORE !== "postgres")
      throw new AdminError("SQL notifications require SQL orders and durable payments.", 503);
    paystackEnvironment(env.PAYSTACK_SECRET_KEY);
  }
  return value as "redis" | "postgres";
}

export function orderNotificationsPaused() {
  const value = process.env.ORDER_NOTIFICATIONS_PAUSED || "false";
  if (!["true", "false"].includes(value))
    throw new AdminError("Notification pause configuration is invalid.", 503);
  return value === "true";
}
export function assertOrderNotificationsWritable() {
  orderNotificationStore();
  if (orderNotificationsPaused() || ordersPaused())
    throw new AdminError("Order notifications are temporarily paused.", 503);
}
export async function sqlOrderNotifications() {
  const { postgresStore } = await import("./db/client");
  const { orderNotificationDomain } = await import("./db/order-notifications");
  return orderNotificationDomain(postgresStore().db, paystackEnvironment());
}
