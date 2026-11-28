import { timingSafeEqual } from "node:crypto";
import { runRestockConfirmations } from "@/lib/restockConfirmationJobs";
export const runtime = "nodejs";
export const maxDuration = 240;
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET,
    supplied = Buffer.from(request.headers.get("authorization") || ""),
    expected = Buffer.from(`Bearer ${secret}`);
  if (!secret || supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
    return new Response(null, { status: 401 });
  try {
    const result = await runRestockConfirmations();
    return Response.json(result, {
      status:
        "acceptancePersistenceFailed" in result && result.acceptancePersistenceFailed > 0
          ? 503
          : 200,
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return Response.json({ error: "Restock confirmations unavailable." }, { status: 503 });
  }
}
