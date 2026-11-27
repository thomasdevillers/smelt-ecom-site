import { timingSafeEqual } from "node:crypto";
import { runOrderNotificationJobs } from "@/lib/orderNotificationJobs";

export const runtime = "nodejs";
export const maxDuration = 240;
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  const supplied = Buffer.from(request.headers.get("authorization") || "");
  const expected = Buffer.from(`Bearer ${secret}`);
  if (!secret || supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
    return new Response(null, { status: 401 });
  try {
    const result = await runOrderNotificationJobs();
    if ("manualReview" in result && result.manualReview > 0)
      console.warn("Order notification jobs held for manual review", {
        count: result.manualReview,
      });
    return Response.json(result, {
      status:
        "acceptancePersistenceFailed" in result && result.acceptancePersistenceFailed > 0
          ? 503
          : 200,
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return Response.json({ error: "Order notification processing unavailable." }, { status: 503 });
  }
}
