import { AdminError } from "./admin/store";
import { paystackEnvironment } from "./payments/paystackEventConfig";
import { stockScope } from "./inventory/stockEnvironment";
type Env = Record<string, string | undefined>;
export function cartVoucherStores(env: Env = process.env) {
  const vouchers = env.VOUCHER_STORE || "redis",
    cart = env.CART_EMAIL_STORE || "redis";
  if (!["redis", "postgres"].includes(vouchers) || !["redis", "postgres"].includes(cart))
    throw new AdminError("Cart/voucher storage configuration is invalid.", 503);
  if ((vouchers === "postgres") !== (cart === "postgres"))
    throw new AdminError("Cart and voucher SQL writers must be selected together.", 503);
  if (vouchers === "postgres") {
    if (env.VERCEL_ENV && env.VERCEL_ENV !== "production")
      throw new AdminError("Cart/voucher SQL access is disabled in previews.", 503);
    if (
      env.ORDER_STORE !== "postgres" ||
      env.PAYSTACK_EVENT_STORE !== "postgres" ||
      env.FOLLOWUP_STORE !== "postgres"
    )
      throw new AdminError("Cart/voucher SQL requires SQL orders, payments and followups.", 503);
    paystackEnvironment(env.PAYSTACK_SECRET_KEY);
    if (env === process.env && !["live", "test"].includes(stockScope()))
      throw new AdminError("Cart/voucher SQL is disabled for local stock-test namespaces.", 503);
  }
  return { vouchers: vouchers as "redis" | "postgres", cart: cart as "redis" | "postgres" };
}
function paused(name: string) {
  const value = process.env[name] || "false";
  if (value !== "true" && value !== "false")
    throw new AdminError("Cart/voucher pause configuration is invalid.", 503);
  return value === "true";
}
export const vouchersPaused = () => paused("VOUCHERS_PAUSED");
export const cartEmailsPaused = () => paused("CART_EMAILS_PAUSED");
export function assertVouchersWritable() {
  cartVoucherStores();
  if (vouchersPaused()) throw new AdminError("Vouchers are temporarily paused.", 503);
}
export function assertCartEmailsWritable() {
  cartVoucherStores();
  if (cartEmailsPaused()) throw new AdminError("Cart emails are temporarily paused.", 503);
}
export async function sqlVouchers(environment = paystackEnvironment()) {
  const { postgresStore } = await import("./db/client"),
    { voucherDomain } = await import("./db/vouchers");
  return voucherDomain(postgresStore().db, environment);
}
export async function sqlCartEmails(environment = paystackEnvironment()) {
  const { postgresStore } = await import("./db/client"),
    { cartEmailDomain } = await import("./db/cart-emails");
  return cartEmailDomain(postgresStore().db, environment);
}
