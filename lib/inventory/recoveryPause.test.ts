import { afterEach, expect, it, vi } from "vitest";
const calls = vi.hoisted(() => ({ redis: vi.fn(), verify: vi.fn() }));
vi.mock("@upstash/redis", () => ({
  Redis: class {
    constructor() {
      calls.redis();
      throw Error("Unexpected Redis access");
    }
  },
}));
vi.mock("../payments/paystack", () => ({ verifyTransaction: calls.verify }));
import { reserveInventory, releaseInventory, commitInventory } from "./inventory";
import {
  reservePurchase,
  releaseRejectedPurchase,
  commitPurchase,
  receiveBatch,
  expirePurchaseReservations,
} from "./purchaseStore";
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
it("fences every stock mutation and expiry provider query under the order recovery pause", async () => {
  vi.stubEnv("ORDER_STORE", "redis");
  vi.stubEnv("ORDER_PAUSED", "true");
  const cart = { green: 1, cream: 0 };
  for (const action of [
    () => reserveInventory(cart, "synthetic"),
    () => releaseInventory("synthetic"),
    () => commitInventory("synthetic", cart),
    () => reservePurchase(cart, "synthetic"),
    () => releaseRejectedPurchase("synthetic"),
    () => commitPurchase("synthetic", cart),
    () => receiveBatch(150, 100),
    () => expirePurchaseReservations(),
  ])
    await expect(action()).rejects.toThrow("paused");
  expect(calls.redis).not.toHaveBeenCalled();
  expect(calls.verify).not.toHaveBeenCalled();
});
