import { requireAdmin } from "@/lib/admin/auth";
import { AdminError, adminFailure, adminJson } from "@/lib/admin/store";
import { orderNotificationStore, sqlOrderNotifications } from "@/lib/orderNotificationPersistence";
import type { OrderNotificationJob } from "@/lib/db/order-notifications";

export const runtime = "nodejs";
export async function GET(request: Request) {
  try {
    await requireAdmin();
    if (orderNotificationStore() !== "postgres")
      throw new AdminError("SQL notification jobs are not enabled.", 503);
    const params = new URL(request.url).searchParams;
    return adminJson(
      await (
        await sqlOrderNotifications()
      ).page(
        Number(params.get("page") || 1),
        (params.get("state") || "manual_review") as OrderNotificationJob["state"],
      ),
    );
  } catch (error) {
    return adminFailure(error);
  }
}
