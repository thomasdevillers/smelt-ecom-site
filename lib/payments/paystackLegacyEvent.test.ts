import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleLegacyPaystackEvent } from "./paystackLegacyEvent";

const mocks = vi.hoisted(() => ({
  notify: vi.fn(),
  failed: vi.fn(),
  meta: vi.fn(),
  inventory: vi.fn(),
  voucher: vi.fn(),
  log: vi.fn(),
  financial: vi.fn(),
}));
vi.mock("../orderConfirmation", () => ({
  sendOrderNotifications: mocks.notify,
  logOrderConfirmationFailure: mocks.log,
}));
vi.mock("../email", () => ({ sendPaymentFailedEmail: mocks.failed }));
vi.mock("../metaConversions", () => ({ sendMetaPurchase: mocks.meta }));
vi.mock("../inventory/inventory", () => ({ commitInventory: mocks.inventory }));
vi.mock("../inventory/checkoutLedger", () => ({ commitCheckoutLedgers: mocks.financial }));
vi.mock("../vouchers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../vouchers")>()),
  commitVoucher: mocks.voucher,
}));
const success = () => ({
  event: "charge.success",
  data: {
    reference: "synthetic",
    amount: 54000,
    currency: "ZAR",
    paid_at: "2026-11-21T11:00:00Z",
    customer: { email: "synthetic@example.invalid" },
    metadata: { cart: { green: 1, cream: 0 }, unitPrice: 450 },
  },
});
beforeEach(() => {
  vi.resetAllMocks();
  mocks.voucher.mockResolvedValue(true);
  mocks.inventory.mockResolvedValue(true);
  mocks.financial.mockResolvedValue(true);
});
afterEach(() => vi.unstubAllEnvs());
function selectSQLInventory() {
  Object.entries({
    INVENTORY_STORE: "postgres",
    ORDER_STORE: "postgres",
    PAYSTACK_EVENT_STORE: "postgres",
    COUPON_STORE: "postgres",
    VOUCHER_STORE: "postgres",
    CART_EMAIL_STORE: "postgres",
    PAYSTACK_SECRET_KEY: "sk_test_synthetic",
    VERCEL_ENV: "",
  }).forEach(([k, v]) => vi.stubEnv(k, v));
}
it("uses one atomic stock/discount commit before notifications when SQL inventory is selected", async () => {
  selectSQLInventory();
  const event = success();
  Object.assign(event.data, { reference: "smeltp-synthetic" });
  Object.assign(event.data.metadata, { inventoryReservation: "smeltp-synthetic" });
  expect((await handleLegacyPaystackEvent(event)).status).toBe(200);
  expect(mocks.financial).toHaveBeenCalledWith(
    "smeltp-synthetic",
    { green: 1, cream: 0 },
    undefined,
    true,
  );
  expect(mocks.inventory).not.toHaveBeenCalled();
  expect(mocks.voucher).not.toHaveBeenCalled();
  expect(mocks.financial.mock.invocationCallOrder[0]).toBeLessThan(
    mocks.notify.mock.invocationCallOrder[0],
  );
});
it("does not send notifications or conversions if the shared financial commit fails", async () => {
  selectSQLInventory();
  mocks.financial.mockResolvedValue(false);
  expect((await handleLegacyPaystackEvent(success())).status).toBe(503);
  expect(mocks.notify).not.toHaveBeenCalled();
  expect(mocks.meta).not.toHaveBeenCalled();
});
describe("preserved legacy payment processing", () => {
  it("keeps voucher, notification and conversion processing for valid successful payments", async () => {
    expect((await handleLegacyPaystackEvent(success())).status).toBe(200);
    expect(mocks.voucher).toHaveBeenCalledWith("synthetic", undefined);
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ reference: "synthetic", amount: 54000 }),
    );
    expect(mocks.meta).toHaveBeenCalledOnce();
  });
  it("retains inventory reservations as a prerequisite to vouchers and emails", async () => {
    const event = success();
    event.data.reference = "smeltp-synthetic";
    mocks.inventory.mockResolvedValue(false);
    expect((await handleLegacyPaystackEvent(event)).status).toBe(503);
    expect(mocks.voucher).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });
  it("keeps voucher and mail failures retryable on the legacy route", async () => {
    mocks.voucher.mockResolvedValueOnce(false);
    expect((await handleLegacyPaystackEvent(success())).status).toBe(503);
    expect(mocks.notify).not.toHaveBeenCalled();
    mocks.notify.mockRejectedValue(new Error("unconfirmed"));
    expect((await handleLegacyPaystackEvent(success())).status).toBe(503);
    expect(mocks.log).toHaveBeenCalledOnce();
    expect(mocks.meta).not.toHaveBeenCalled();
  });
  it("retains legacy failure emails", async () => {
    expect((await handleLegacyPaystackEvent({ ...success(), event: "charge.failed" })).status).toBe(
      200,
    );
    expect(mocks.failed).toHaveBeenCalledOnce();
    expect(mocks.notify).not.toHaveBeenCalled();
  });
});
