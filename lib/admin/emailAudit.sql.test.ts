import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  hgetall: vi.fn(),
  mget: vi.fn(),
  set: vi.fn(),
  receipts: vi.fn(),
  verify: vi.fn(),
}));
vi.mock("./store", async (original) => ({
  ...(await original<typeof import("./store")>()),
  adminStore: () => mocks,
}));
vi.mock("../payments/paystack", () => ({ verifyTransaction: mocks.verify }));
vi.mock("../orderNotificationPersistence", async (original) => ({
  ...(await original<typeof import("../orderNotificationPersistence")>()),
  sqlOrderNotifications: async () => ({ receipts: mocks.receipts }),
}));
import { runEmailAudit } from "./emailAudit";
import { orderNotificationIdentity } from "../orderNotificationPersistence";
const reference = "smeltp-12345678-1234-4123-8123-123456789abc";
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("ORDER_NOTIFICATION_STORE", "postgres");
  vi.stubEnv("ORDER_STORE", "postgres");
  vi.stubEnv("PAYSTACK_EVENT_STORE", "postgres");
  vi.stubEnv("PAYSTACK_SECRET_KEY", "sk_test_synthetic");
  vi.stubEnv("VERCEL_ENV", "");
  mocks.hgetall.mockResolvedValue({
    [reference]: { status: "paid", createdAt: "2026-11-01T12:00:00Z", green: 1, cream: 0 },
  });
  mocks.receipts.mockResolvedValue(
    ["customer", "owner"].map((audience) => ({
      id: orderNotificationIdentity(reference, audience as "customer" | "owner").id,
      state: "accepted",
    })),
  );
});
afterEach(() => vi.unstubAllEnvs());
describe("SQL receipt selection in the email audit", () => {
  it("reads accepted SQL receipts without consulting the inactive Redis copy", async () => {
    expect(await runEmailAudit(Date.parse("2026-11-27T12:00:00Z"))).toMatchObject({
      checked: 1,
      issues: [],
    });
    expect(mocks.mget).not.toHaveBeenCalled();
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.receipts).toHaveBeenCalledOnce();
  });
  it("does not fall back to Redis or report missing mail after SQL failure", async () => {
    mocks.receipts.mockRejectedValue(new Error("Synthetic SQL outage"));
    await expect(runEmailAudit(Date.parse("2026-11-27T12:00:00Z"))).rejects.toThrow();
    expect(mocks.mget).not.toHaveBeenCalled();
    expect(mocks.set).not.toHaveBeenCalled();
  });
});
