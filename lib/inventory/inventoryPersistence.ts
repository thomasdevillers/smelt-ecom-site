import { AdminError } from "../admin/store";
import { paystackEnvironment } from "../payments/paystackEventConfig";
import { stockScope } from "./stockEnvironment";
type Env = Record<string, string | undefined>;
export function inventoryStore(env: Env = process.env): "redis" | "postgres" {
  const store = env.INVENTORY_STORE || "redis";
  if (store !== "redis" && store !== "postgres")
    throw new AdminError("Inventory storage configuration is invalid.", 503);
  if (store === "postgres") {
    if (env.VERCEL_ENV && env.VERCEL_ENV !== "production")
      throw new AdminError("Inventory SQL access is disabled in previews.", 503);
    if (
      [
        "ORDER_STORE",
        "PAYSTACK_EVENT_STORE",
        "COUPON_STORE",
        "VOUCHER_STORE",
        "CART_EMAIL_STORE",
      ].some((name) => env[name] !== "postgres")
    )
      throw new AdminError(
        "Inventory SQL requires SQL orders, payments, coupons and vouchers.",
        503,
      );
    paystackEnvironment(env.PAYSTACK_SECRET_KEY);
  }
  return store;
}
export function inventoryPaused() {
  const value = process.env.INVENTORY_PAUSED || "false";
  if (!["true", "false"].includes(value))
    throw new AdminError("Inventory pause configuration is invalid.", 503);
  return value === "true";
}
export function assertInventoryWritable() {
  inventoryStore();
  if (inventoryPaused() || process.env.ORDER_PAUSED === "true")
    throw new AdminError("Inventory is temporarily paused.", 503);
}
export async function sqlInventory() {
  const { postgresStore } = await import("../db/client"),
    { inventoryDomain } = await import("../db/inventory-ledger");
  return inventoryDomain(postgresStore().db, stockScope());
}
export async function sqlCheckoutLedger() {
  const environment = paystackEnvironment();
  if (stockScope() !== environment)
    throw new AdminError(
      "Local stock-test namespaces cannot use live/test financial ledgers.",
      503,
    );
  const { postgresStore } = await import("../db/client"),
    { checkoutLedger } = await import("../db/checkout-ledger");
  return checkoutLedger(postgresStore().db, environment);
}
