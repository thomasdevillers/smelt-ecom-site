import { AdminError, digest } from "./admin/store";
import { paystackEnvironment } from "./payments/paystackEventConfig";
import { stockScope } from "./inventory/stockEnvironment";
export function restockStore(
  env: Record<string, string | undefined> = process.env,
): "redis" | "postgres" {
  const value = env.RESTOCK_STORE || "redis";
  if (value !== "redis" && value !== "postgres")
    throw new AdminError("Restock storage configuration is invalid.", 503);
  if (value === "postgres") {
    if (env.VERCEL_ENV && env.VERCEL_ENV !== "production")
      throw new AdminError("Restock SQL access is disabled in previews.", 503);
    paystackEnvironment(env.PAYSTACK_SECRET_KEY);
    if (env === process.env && !["live", "test"].includes(stockScope()))
      throw new AdminError("Restock SQL access is disabled for local stock-test namespaces.", 503);
  }
  return value;
}
export function restockPaused() {
  const pause = process.env.RESTOCK_PAUSED || "false";
  if (pause !== "true" && pause !== "false")
    throw new AdminError("Restock pause configuration is invalid.", 503);
  return pause === "true";
}
export function assertRestockWritable() {
  restockStore();
  if (restockPaused()) throw new AdminError("Restock requests are temporarily paused.", 503);
}
export const restockConfirmationId = (
  environment: "live" | "test",
  id: string,
  createdAt: string,
) => `restock-confirmation/${environment}/${id}/${digest(createdAt)}`;
export async function sqlRestock() {
  const { postgresStore } = await import("./db/client");
  const { restockDomain } = await import("./db/restock");
  return restockDomain(postgresStore().db, paystackEnvironment());
}
