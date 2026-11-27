import { AdminError } from "./admin/store";
import { paystackEnvironment } from "./payments/paystackEventConfig";

export function emailAuditStore(
  env: Record<string, string | undefined> = process.env,
): "redis" | "postgres" {
  const value = env.EMAIL_AUDIT_STORE || "redis";
  if (value !== "redis" && value !== "postgres")
    throw new AdminError("Email audit storage configuration is invalid.", 503);
  if (value === "postgres") {
    if (env.VERCEL_ENV && env.VERCEL_ENV !== "production")
      throw new AdminError("Email audit SQL access is disabled in previews.", 503);
    paystackEnvironment(env.PAYSTACK_SECRET_KEY);
  }
  return value;
}
export function assertEmailAuditWritable() {
  emailAuditStore();
  const pause = process.env.EMAIL_AUDIT_PAUSED || "false";
  if (pause !== "true" && pause !== "false")
    throw new AdminError("Email audit pause configuration is invalid.", 503);
  if (pause === "true") throw new AdminError("Email audit changes are temporarily paused.", 503);
}
export async function sqlEmailAudit() {
  const { postgresStore } = await import("./db/client");
  const { emailAuditDomain } = await import("./db/email-audit");
  return emailAuditDomain(postgresStore().db, paystackEnvironment());
}
