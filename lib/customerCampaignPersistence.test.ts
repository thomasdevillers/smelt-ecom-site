import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  redis: vi.fn(),
  domain: { receipts: vi.fn(), attempts: vi.fn(), claim: vi.fn(), settle: vi.fn() },
}));
vi.mock("server-only", () => ({}));
vi.mock("./db/client", () => ({ postgresStore: () => ({ db: {} }) }));
vi.mock("./db/customer-campaigns", () => ({ customerCampaignDomain: () => mocks.domain }));
vi.mock("./admin/store", async (original) => ({
  ...(await original<typeof import("./admin/store")>()),
  adminStore: () => {
    mocks.redis();
    throw Error("Inactive Redis business reads forbidden");
  },
}));
import {
  assertCustomerCampaignWritable,
  customerCampaignPersistence,
  customerCampaignStore,
} from "./customerCampaignPersistence";
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("CUSTOMER_CAMPAIGN_STORE", "postgres");
  vi.stubEnv("CUSTOMER_CAMPAIGNS_PAUSED", "false");
  vi.stubEnv("ORDER_STORE", "postgres");
  vi.stubEnv("VERCEL_ENV", "");
});
afterEach(() => vi.unstubAllEnvs());
it("routes historical receipt/counter reads exclusively to the selected SQL store", async () => {
  mocks.domain.receipts.mockResolvedValue({});
  mocks.domain.attempts.mockResolvedValue(75);
  const store = await customerCampaignPersistence("live", "smelt100");
  expect(await store.receipts()).toEqual({});
  expect(await store.attempts("2026-11-29")).toBe(75);
  expect(mocks.redis).not.toHaveBeenCalled();
});
it("never falls back to Redis after SQL failure", async () => {
  mocks.domain.receipts.mockRejectedValue(Error("SQL offline"));
  const store = await customerCampaignPersistence("live", "smelt100");
  await expect(store.receipts()).rejects.toThrow("SQL offline");
  expect(mocks.redis).not.toHaveBeenCalled();
});
it("fences preview access, invalid settings and paused writes", () => {
  vi.stubEnv("VERCEL_ENV", "preview");
  expect(() => customerCampaignStore()).toThrow("previews");
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv("CUSTOMER_CAMPAIGNS_PAUSED", "true");
  expect(() => assertCustomerCampaignWritable()).toThrow("paused");
  vi.stubEnv("CUSTOMER_CAMPAIGNS_PAUSED", "invalid");
  expect(() => assertCustomerCampaignWritable()).toThrow("invalid");
  vi.stubEnv("CUSTOMER_CAMPAIGN_STORE", "invalid");
  expect(() => customerCampaignStore()).toThrow("invalid");
});
