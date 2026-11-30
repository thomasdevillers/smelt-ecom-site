import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  assert: vi.fn(),
  ledger: vi.fn(),
  allocations: vi.fn(),
  verify: vi.fn(),
  release: vi.fn(),
}));
vi.mock("../payments/paystack", () => ({ verifyTransaction: mocks.verify }));
vi.mock("./checkoutLedger", () => ({
  assertCheckoutLedgersWritable: mocks.assert,
  releaseCheckoutLedgers: mocks.release,
}));
vi.mock("./inventoryPersistence", () => ({
  sqlInventory: async () => ({ allocations: mocks.allocations }),
  sqlCheckoutLedger: mocks.ledger,
}));
vi.mock("./inventory", () => ({ RESERVATION_TTL_SECONDS: 3600 }));
import { expireSQLPurchaseReservations } from "./sqlInventoryExpiry";
const now = Date.now(),
  reference = "smeltp-synthetic";
beforeEach(() => {
  vi.resetAllMocks();
  mocks.allocations.mockResolvedValue([
    { reference, payload: { status: "held", createdAt: new Date(now - 3600001).toISOString() } },
  ]);
  mocks.verify.mockResolvedValue({ reference, status: "failed" });
  mocks.release.mockResolvedValue(true);
});
it("releases only a due hold after exact-reference failed/abandoned provider verification", async () => {
  expect(await expireSQLPurchaseReservations(now)).toEqual({ released: 1, paid: 0, retained: 0 });
  expect(mocks.release).toHaveBeenCalledWith(
    reference,
    undefined,
    new Date(now - 3600000).toISOString(),
    new Date(now).toISOString(),
  );
  expect(mocks.verify.mock.invocationCallOrder[0]).toBeLessThan(
    mocks.release.mock.invocationCallOrder[0],
  );
});
it.each(["success", "pending", "ongoing", "unknown"])(
  "retains %s outcomes without bypassing SQL effect guards",
  async (status) => {
    mocks.verify.mockResolvedValue({ reference, status });
    expect(await expireSQLPurchaseReservations(now)).toEqual({ released: 0, paid: 0, retained: 1 });
    expect(mocks.release).not.toHaveBeenCalled();
  },
);
it("retains holds on reference mismatch, provider errors or financial reconciliation failure", async () => {
  mocks.verify.mockResolvedValueOnce({ reference: "another-reference", status: "failed" });
  expect(await expireSQLPurchaseReservations(now)).toMatchObject({ retained: 1 });
  expect(mocks.release).not.toHaveBeenCalled();
  mocks.verify.mockRejectedValueOnce(Error("Provider unavailable"));
  expect(await expireSQLPurchaseReservations(now)).toMatchObject({ retained: 1 });
  mocks.release.mockRejectedValueOnce(Error("Ambiguous ledger"));
  expect(await expireSQLPurchaseReservations(now)).toMatchObject({ retained: 1 });
});
it("does not query providers for recent, terminal or isolated local stock ownership", async () => {
  mocks.allocations.mockResolvedValue([
    { reference, payload: { status: "held", createdAt: new Date(now).toISOString() } },
    { reference: "paid", payload: { status: "paid", createdAt: "2026-01-01T00:00:00.000Z" } },
  ]);
  expect(await expireSQLPurchaseReservations(now)).toEqual({ released: 0, paid: 0, retained: 0 });
  expect(mocks.verify).not.toHaveBeenCalled();
  mocks.ledger.mockRejectedValue(Error("Local namespace"));
  await expect(expireSQLPurchaseReservations(now)).rejects.toThrow("Local");
  expect(mocks.verify).not.toHaveBeenCalled();
});
it("checks financial pauses before any provider or inventory operation", async () => {
  mocks.assert.mockImplementation(() => {
    throw Error("Paused");
  });
  await expect(expireSQLPurchaseReservations(now)).rejects.toThrow("Paused");
  expect(mocks.ledger).not.toHaveBeenCalled();
  expect(mocks.allocations).not.toHaveBeenCalled();
  expect(mocks.verify).not.toHaveBeenCalled();
});
