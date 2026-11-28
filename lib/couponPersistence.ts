import { AdminError } from "./admin/store";
import { paystackEnvironment } from "./payments/paystackEventConfig";
export function couponStore(
  env: Record<string, string | undefined> = process.env,
): "redis" | "postgres" {
  const value = env.COUPON_STORE || "redis";
  if (value !== "redis" && value !== "postgres")
    throw new AdminError("Coupon storage configuration is invalid.", 503);
  if (value === "postgres") {
    if (env.VERCEL_ENV && env.VERCEL_ENV !== "production")
      throw new AdminError("Coupon SQL access is disabled in previews.", 503);
    if (env.ORDER_STORE !== "postgres" || env.PAYSTACK_EVENT_STORE !== "postgres")
      throw new AdminError("SQL coupons require SQL orders and durable payment processing.", 503);
    paystackEnvironment(env.PAYSTACK_SECRET_KEY);
  }
  return value;
}
export function assertCouponsWritable() {
  couponStore();
  const paused = process.env.COUPONS_PAUSED || "false";
  if (paused !== "true" && paused !== "false")
    throw new AdminError("Coupon pause configuration is invalid.", 503);
  if (paused === "true") throw new AdminError("Coupon changes are temporarily paused.", 503);
}
export async function sqlCoupons() {
  const { postgresStore } = await import("./db/client");
  const { couponDomain } = await import("./db/coupons");
  return couponDomain(postgresStore().db, paystackEnvironment());
}
