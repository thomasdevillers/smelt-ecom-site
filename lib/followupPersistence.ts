import { AdminError } from "./admin/store";
import { paystackEnvironment } from "./payments/paystackEventConfig";

export function followupStore(
  env: Record<string, string | undefined> = process.env,
): "redis" | "postgres" {
  const store = env.FOLLOWUP_STORE || "redis";
  if (store !== "redis" && store !== "postgres")
    throw new AdminError("Follow-up storage configuration is invalid.", 503);
  if (store === "postgres") {
    if (env.VERCEL_ENV && env.VERCEL_ENV !== "production")
      throw new AdminError("Follow-up SQL access is disabled in previews.", 503);
    paystackEnvironment(env.PAYSTACK_SECRET_KEY);
    if (env.ORDER_STORE !== "postgres" || env.PAYSTACK_EVENT_STORE !== "postgres")
      throw new AdminError("Follow-up SQL requires SQL orders and payments.", 503);
  }
  return store;
}
export function followupsPaused() {
  const pause = process.env.FOLLOWUPS_PAUSED || "false";
  if (pause !== "true" && pause !== "false")
    throw new AdminError("Follow-up pause configuration is invalid.", 503);
  return pause === "true";
}
export function assertFollowupsWritable() {
  followupStore();
  if (followupsPaused()) throw new AdminError("Checkout follow-ups are temporarily paused.", 503);
}
export async function sqlFollowups() {
  const { postgresStore } = await import("./db/client");
  const { followupDomain } = await import("./db/followups");
  return followupDomain(postgresStore().db, paystackEnvironment());
}
