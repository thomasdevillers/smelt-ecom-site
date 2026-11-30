import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  environment: vi.fn(),
  redis: vi.fn(),
  domain: {
    balances: vi.fn(),
    reserve: vi.fn(),
    allocation: vi.fn(),
    allocations: vi.fn(),
    receive: vi.fn(),
    commit: vi.fn(),
    legacyReserve: vi.fn(),
    legacyRelease: vi.fn(),
    legacyCommit: vi.fn(),
  },
  financial: { commit: vi.fn(), reserve: vi.fn(), release: vi.fn() },
}));
vi.mock("server-only", () => ({}));
vi.mock("../db/client", () => ({ postgresStore: () => ({ db: {} }) }));
vi.mock("../db/inventory-ledger", () => ({
  inventoryDomain: (_db: unknown, environment: string) => {
    mocks.environment(environment);
    return mocks.domain;
  },
}));
vi.mock("../db/checkout-ledger", () => ({ checkoutLedger: () => mocks.financial }));
vi.mock("../admin/store", async (original) => ({
  ...(await original<typeof import("../admin/store")>()),
  adminStore: () => {
    mocks.redis();
    throw Error("Inactive Redis inventory reads forbidden");
  },
}));
vi.mock("@upstash/redis", () => ({
  Redis: class {
    constructor() {
      mocks.redis();
      throw Error("Inactive Redis stock store forbidden");
    }
  },
}));
import { inventoryStore, assertInventoryWritable, sqlCheckoutLedger } from "./inventoryPersistence";
import { getInventory, reserveInventory, commitInventory, releaseInventory } from "./inventory";
import {
  getAvailability,
  batchReceived,
  purchaseNeedsReview,
  fulfilmentAllocationOverrides,
  resolvePurchasePreorder,
  commitPurchase,
  releaseRejectedPurchase,
} from "./purchaseStore";
import { PREORDER_BATCH } from "./preorders";
beforeEach(() => {
  vi.resetAllMocks();
  Object.entries({
    INVENTORY_STORE: "postgres",
    INVENTORY_PAUSED: "false",
    ORDER_PAUSED: "false",
    ORDER_STORE: "postgres",
    PAYSTACK_EVENT_STORE: "postgres",
    FOLLOWUP_STORE: "postgres",
    COUPON_STORE: "postgres",
    VOUCHER_STORE: "postgres",
    CART_EMAIL_STORE: "postgres",
    VOUCHERS_PAUSED: "false",
    COUPONS_PAUSED: "false",
    PAYSTACK_SECRET_KEY: "sk_test_synthetic",
    VERCEL_ENV: "",
    NODE_ENV: "test",
  }).forEach(([k, v]) => vi.stubEnv(k, v));
  mocks.domain.balances.mockResolvedValue({
    stock: { green: 0, cream: 0 },
    quota: { green: 0, cream: 0, received: null },
  });
  mocks.domain.allocation.mockResolvedValue({ status: "paid", preorderGreen: 0, preorderCream: 0 });
  mocks.domain.allocations.mockResolvedValue([]);
});
afterEach(() => vi.unstubAllEnvs());
it("requires SQL financial authorities and rejects previews, invalid stores and pauses", () => {
  expect(inventoryStore()).toBe("postgres");
  vi.stubEnv("VOUCHER_STORE", "redis");
  expect(() => inventoryStore()).toThrow("requires");
  vi.stubEnv("VOUCHER_STORE", "postgres");
  vi.stubEnv("VERCEL_ENV", "preview");
  expect(() => inventoryStore()).toThrow("previews");
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv("INVENTORY_PAUSED", "true");
  expect(() => assertInventoryWritable()).toThrow("paused");
  vi.stubEnv("INVENTORY_PAUSED", "bad");
  expect(() => assertInventoryWritable()).toThrow("invalid");
});
it("routes stock/availability/allocation reads only to SQL and never seeds balances", async () => {
  expect(await getInventory()).toEqual({ green: 0, cream: 0 });
  expect(await getAvailability()).toMatchObject({
    green: 0,
    cream: 0,
    preorder: { green: 0, cream: 0 },
  });
  expect(await batchReceived()).toBe(false);
  expect(await purchaseNeedsReview("smeltp-synthetic")).toBe(false);
  expect(await fulfilmentAllocationOverrides()).toEqual({});
  expect(mocks.redis).not.toHaveBeenCalled();
});
it("preserves customer preorder promises and reads current paid allocations only for fulfilment", async () => {
  const promise = {
    batch: PREORDER_BATCH,
    arrival: "30 November 2026",
    timing: "dispatch",
    quantities: { green: 1, cream: 0 },
  };
  expect(await resolvePurchasePreorder("smeltp-synthetic", promise)).toEqual(promise);
  expect(await resolvePurchasePreorder("smeltp-synthetic", promise, true)).toBeUndefined();
  expect(mocks.redis).not.toHaveBeenCalled();
});
it("routes old stock-only mutations to SQL and rejected initializations through shared release", async () => {
  await reserveInventory({ green: 1, cream: 0 }, "smelt-synthetic");
  await commitInventory("smelt-synthetic", { green: 1, cream: 0 });
  await releaseInventory("smelt-synthetic");
  await commitPurchase("smeltp-synthetic", { green: 1, cream: 0 });
  await releaseRejectedPurchase("smeltp-synthetic");
  expect(mocks.domain.legacyReserve).toHaveBeenCalled();
  expect(mocks.domain.legacyCommit).toHaveBeenCalled();
  expect(mocks.domain.legacyRelease).toHaveBeenCalled();
  expect(mocks.domain.commit).toHaveBeenCalled();
  expect(mocks.financial.release).toHaveBeenCalledWith(
    "smeltp-synthetic",
    undefined,
    undefined,
    undefined,
  );
  expect(mocks.redis).not.toHaveBeenCalled();
});
it("fails closed rather than falling back to Redis after a SQL read failure", async () => {
  mocks.domain.balances.mockRejectedValue(Error("SQL offline"));
  await expect(getInventory()).rejects.toThrow("SQL offline");
  expect(mocks.redis).not.toHaveBeenCalled();
});
it("keeps isolated local stock ownership separate and rejects it before creating payment effects", async () => {
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("VERCEL", "");
  await getInventory();
  expect(mocks.environment).toHaveBeenCalledWith("local-preorder-test");
  await expect(sqlCheckoutLedger()).rejects.toThrow("Local stock-test");
  expect(mocks.financial.reserve).not.toHaveBeenCalled();
});
