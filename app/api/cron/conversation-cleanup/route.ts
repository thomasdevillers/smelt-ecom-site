import { timingSafeEqual } from "node:crypto";
import {
  conversationStore,
  conversationsPaused,
  sqlConversations,
} from "@/lib/conversationPersistence";

export const runtime = "nodejs";
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  const supplied = Buffer.from(request.headers.get("authorization") || "");
  const expected = Buffer.from(`Bearer ${secret}`);
  if (!secret || supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
    return new Response(null, { status: 401 });
  try {
    if (conversationStore() !== "postgres" || conversationsPaused())
      return Response.json({ skipped: true });
    return Response.json(await (await sqlConversations()).cleanup(), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return Response.json({ error: "Conversation cleanup unavailable." }, { status: 503 });
  }
}
