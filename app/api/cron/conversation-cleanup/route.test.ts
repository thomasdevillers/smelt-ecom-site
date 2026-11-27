import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ cleanup: vi.fn() }));
vi.mock("@/lib/conversationPersistence", async (original) => ({
  ...(await original<typeof import("@/lib/conversationPersistence")>()),
  sqlConversations: async () => ({ cleanup: mocks.cleanup }),
}));
import { GET } from "./route";
const request = (authorized = true) =>
  new Request("https://example.invalid/api/cron/conversation-cleanup", {
    headers: authorized ? { authorization: "Bearer synthetic" } : {},
  });
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("CRON_SECRET", "synthetic");
  vi.stubEnv("CONVERSATION_STORE", "postgres");
  vi.stubEnv("CONVERSATIONS_PAUSED", "false");
  vi.stubEnv("VERCEL_ENV", "production");
  mocks.cleanup.mockResolvedValue({ expiredConversations: 2 });
});
afterEach(() => vi.unstubAllEnvs());
describe("conversation retention cleanup", () => {
  it("requires cron authentication before accessing records", async () => {
    expect((await GET(request(false))).status).toBe(401);
    expect(mocks.cleanup).not.toHaveBeenCalled();
  });
  it("skips legacy storage and paused domains", async () => {
    vi.stubEnv("CONVERSATION_STORE", "redis");
    expect(await (await GET(request())).json()).toEqual({ skipped: true });
    vi.stubEnv("CONVERSATION_STORE", "postgres");
    vi.stubEnv("CONVERSATIONS_PAUSED", "true");
    expect(await (await GET(request())).json()).toEqual({ skipped: true });
    expect(mocks.cleanup).not.toHaveBeenCalled();
  });
  it("returns aggregates and fails closed on SQL/configuration errors", async () => {
    expect(await (await GET(request())).json()).toEqual({ expiredConversations: 2 });
    mocks.cleanup.mockRejectedValue(new Error("sensitive synthetic details"));
    expect(await (await GET(request())).json()).toEqual({
      error: "Conversation cleanup unavailable.",
    });
    vi.stubEnv("CONVERSATIONS_PAUSED", "typo");
    expect((await GET(request())).status).toBe(503);
  });
});
