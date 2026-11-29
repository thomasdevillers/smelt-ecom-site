import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ domain: { suppressed: vi.fn() }, redis: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("./db/client", () => ({ postgresStore: () => ({ db: {} }) }));
vi.mock("./db/cart-emails", () => ({
  cartEmailDomain: (_db: unknown, environment: string) => {
    if (environment !== "live") throw Error("Explicit live campaign ownership required");
    return mocks.domain;
  },
}));
vi.mock("./admin/store", async (original) => ({
  ...(await original<typeof import("./admin/store")>()),
  adminStore: () => {
    mocks.redis();
    throw Error("Inactive Redis business reads forbidden");
  },
}));
import {
  cartVoucherStores,
  assertVouchersWritable,
  assertCartEmailsWritable,
} from "./cartVoucherPersistence";
import { cartEmailSuppression } from "./cartEmailSequence";
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("VOUCHER_STORE", "postgres");
  vi.stubEnv("CART_EMAIL_STORE", "postgres");
  vi.stubEnv("VOUCHERS_PAUSED", "false");
  vi.stubEnv("CART_EMAILS_PAUSED", "false");
  vi.stubEnv("ORDER_STORE", "postgres");
  vi.stubEnv("PAYSTACK_EVENT_STORE", "postgres");
  vi.stubEnv("FOLLOWUP_STORE", "postgres");
  vi.stubEnv("PAYSTACK_SECRET_KEY", "sk_test_synthetic");
  vi.stubEnv("VERCEL_ENV", "");
});
afterEach(() => vi.unstubAllEnvs());
it("requires coupled cart/voucher authority and SQL order/payment/followup dependencies", () => {
  expect(cartVoucherStores()).toEqual({ vouchers: "postgres", cart: "postgres" });
  vi.stubEnv("CART_EMAIL_STORE", "redis");
  expect(() => cartVoucherStores()).toThrow("together");
  vi.stubEnv("CART_EMAIL_STORE", "postgres");
  vi.stubEnv("FOLLOWUP_STORE", "redis");
  expect(() => cartVoucherStores()).toThrow("requires");
});
it("fails closed for previews, invalid flags and both mutation pauses", () => {
  vi.stubEnv("VERCEL_ENV", "preview");
  expect(() => cartVoucherStores()).toThrow("previews");
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv("VOUCHERS_PAUSED", "true");
  expect(() => assertVouchersWritable()).toThrow("paused");
  vi.stubEnv("CART_EMAILS_PAUSED", "true");
  expect(() => assertCartEmailsWritable()).toThrow("paused");
  vi.stubEnv("VOUCHERS_PAUSED", "invalid");
  expect(() => assertVouchersWritable()).toThrow("invalid");
});
it("reads live thank-you opt-outs from selected SQL even while the ordinary local Paystack key is test", async () => {
  mocks.domain.suppressed.mockResolvedValue({ at: "original", source: "customer" });
  expect(await cartEmailSuppression("synthetic@example.invalid", "live")).toMatchObject({
    source: "customer",
  });
  expect(mocks.redis).not.toHaveBeenCalled();
});
it("never falls back to inactive Redis suppressions if SQL fails", async () => {
  mocks.domain.suppressed.mockRejectedValue(Error("SQL offline"));
  await expect(cartEmailSuppression("synthetic@example.invalid", "live")).rejects.toThrow(
    "SQL offline",
  );
  expect(mocks.redis).not.toHaveBeenCalled();
});
