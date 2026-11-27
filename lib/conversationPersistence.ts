import { AdminError } from "./admin/store";

export const CONVERSATION_RETENTION_DAYS = 90;
export const conversationExpiry = (updatedAt: string) =>
  new Date(Date.parse(updatedAt) + CONVERSATION_RETENTION_DAYS * 86_400_000).toISOString();

export function conversationStore(
  env: Record<string, string | undefined> = process.env,
): "redis" | "postgres" {
  const value = env.CONVERSATION_STORE || "redis";
  if (!["redis", "postgres"].includes(value))
    throw new AdminError("Conversation storage configuration is invalid.", 503);
  if (value === "postgres" && env.VERCEL_ENV && env.VERCEL_ENV !== "production")
    throw new AdminError("Conversation SQL access is disabled in previews.", 503);
  return value as "redis" | "postgres";
}

export function conversationsPaused() {
  const value = process.env.CONVERSATIONS_PAUSED || "false";
  if (!["true", "false"].includes(value))
    throw new AdminError("Conversation pause configuration is invalid.", 503);
  return value === "true";
}

export function assertConversationsWritable() {
  conversationStore();
  if (conversationsPaused())
    throw new AdminError("Saved conversations are temporarily paused.", 503);
}

export async function sqlConversations() {
  const { postgresStore } = await import("./db/client");
  const { conversationDomain } = await import("./db/conversation-domain");
  return conversationDomain(postgresStore().db, process.env.VERCEL_ENV || "local");
}
