import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  redis: { zrange: vi.fn(), get: vi.fn(), zrem: vi.fn(), zadd: vi.fn() },
  sql: { due: vi.fn(), get: vi.fn(), remove: vi.fn(), schedule: vi.fn() },
}));
vi.mock("./admin/store", async (original) => ({
  ...(await original<typeof import("./admin/store")>()),
  adminStore: () => mocks.redis,
}));
vi.mock("./followupPersistence", async (original) => ({
  ...(await original<typeof import("./followupPersistence")>()),
  sqlFollowups: async () => mocks.sql,
}));
import {
  customerFollowupDue,
  getCustomerFollowup,
  removeCustomerFollowup,
  scheduleCustomerFollowup,
} from "./followupQueue";
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("FOLLOWUP_STORE", "postgres");
  vi.stubEnv("ORDER_STORE", "postgres");
  vi.stubEnv("PAYSTACK_EVENT_STORE", "postgres");
  vi.stubEnv("PAYSTACK_SECRET_KEY", "sk_test_synthetic");
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv("FOLLOWUPS_PAUSED", "false");
});
afterEach(() => vi.unstubAllEnvs());
it("routes every customer lead/queue operation exclusively to SQL once selected", async () => {
  await customerFollowupDue(123);
  await getCustomerFollowup("id");
  await removeCustomerFollowup("id");
  await scheduleCustomerFollowup("id", 456);
  expect(mocks.sql.due).toHaveBeenCalledWith("customer", 123);
  expect(mocks.sql.get).toHaveBeenCalledWith("id");
  expect(mocks.sql.remove).toHaveBeenCalledWith("customer", "id");
  expect(mocks.sql.schedule).toHaveBeenCalledWith("customer", "id", 456);
  for (const call of Object.values(mocks.redis)) expect(call).not.toHaveBeenCalled();
});
it("does not fall back to stale Redis on a SQL error", async () => {
  mocks.sql.get.mockRejectedValue(new Error("offline"));
  await expect(getCustomerFollowup("id")).rejects.toThrow("offline");
  expect(mocks.redis.get).not.toHaveBeenCalled();
});
it("fences queue mutations during followup cutover but permits selected reads", async () => {
  vi.stubEnv("FOLLOWUPS_PAUSED", "true");
  await expect(removeCustomerFollowup("id")).rejects.toThrow("paused");
  await expect(scheduleCustomerFollowup("id", 1)).rejects.toThrow("paused");
  await getCustomerFollowup("id");
  expect(mocks.sql.get).toHaveBeenCalled();
  expect(mocks.sql.remove).not.toHaveBeenCalled();
  expect(mocks.sql.schedule).not.toHaveBeenCalled();
});
