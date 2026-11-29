import { AdminError } from "./admin/store";
import { paystackEnvironment } from "./payments/paystackEventConfig";
export function reviewOutreachStore(
  env: Record<string, string | undefined> = process.env,
): "redis" | "postgres" {
  const store = env.REVIEW_OUTREACH_STORE || "redis";
  if (store !== "redis" && store !== "postgres")
    throw new AdminError("Review outreach storage is invalid.", 503);
  if (store === "postgres") {
    if (env.VERCEL_ENV && env.VERCEL_ENV !== "production")
      throw new AdminError("Review outreach SQL is disabled in previews.", 503);
    if (env.ORDER_STORE !== "postgres" || env.REVIEW_CUSTOM_STORE !== "postgres")
      throw new AdminError("Review outreach SQL requires SQL orders and reviews.", 503);
    paystackEnvironment(env.PAYSTACK_SECRET_KEY);
  }
  return store;
}
export function reviewOutreachPaused() {
  const value = process.env.REVIEW_OUTREACH_PAUSED || "false";
  if (value !== "true" && value !== "false")
    throw new AdminError("Review outreach pause is invalid.", 503);
  return value === "true";
}
export function assertReviewOutreachWritable() {
  reviewOutreachStore();
  if (reviewOutreachPaused()) throw new AdminError("Review outreach is temporarily paused.", 503);
}
export async function sqlReviewOutreach() {
  const { postgresStore } = await import("./db/client");
  const { reviewOutreachDomain } = await import("./db/review-outreach");
  return reviewOutreachDomain(postgresStore().db, paystackEnvironment());
}
