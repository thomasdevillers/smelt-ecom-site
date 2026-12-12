import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("@/lib/checkout/rateLimit", () => ({ limitCheckout: vi.fn() }));
// Pins the pre-order campaign: these expectations (R450 bundles, consent, pre-order copy)
// must not follow the live storefront switch. Normal-mode pricing: salesMode.test.ts.
vi.mock("../salesMode", async (original) => ({
  ...(await original<typeof import("../salesMode")>()),
  PREORDER_MODE: true,
  PREORDER_PRICE: 450,
}));
vi.mock("@/lib/payments/paystack", () => ({
  isPaystackConfigured: () => true,
  PaystackInitializationRejected: class extends Error {},
  initializeTransaction: vi.fn().mockResolvedValue({
    authorizationUrl: "https://checkout.paystack.com/test",
    accessCode: "test-access",
    reference: "test",
  }),
}));
vi.mock("@/lib/inventory/inventory", () => ({
  createInventoryReservationId: () => "smelt-00000000-0000-4000-8000-000000000000",
}));
vi.mock("@/lib/vouchers", () => ({
  reserveVoucher: vi.fn().mockResolvedValue({ id: "a".repeat(64), amount: 50 }),
  releaseVoucherReservation: vi.fn(),
  releaseVoucherCodeReservation: vi.fn(),
}));
vi.mock("@/lib/inventory/checkoutLedger", () => ({ reserveCheckoutLedgers: vi.fn() }));
import { POST } from "@/app/api/checkout/route";
import { initializeTransaction } from "@/lib/payments/paystack";
import { PRICING_VERSION } from "../pricing";
import { reserveVoucher } from "@/lib/vouchers";
vi.mock("@/lib/inventory/purchaseStore", () => ({
  releaseRejectedPurchase: vi.fn(),
  reservePurchase: vi.fn().mockResolvedValue({ reserved: true }),
  getAvailability: vi
    .fn()
    .mockResolvedValue({ green: 0, cream: 13, preorder: { green: 0, cream: 0 } }),
}));
import { reservePurchase } from "@/lib/inventory/purchaseStore";
import { reserveCheckoutLedgers } from "@/lib/inventory/checkoutLedger";
import { limitCheckout } from "@/lib/checkout/rateLimit";
import { AppError } from "../errors";
import { ATTRIBUTION_WINDOW_MS, captureTouch, mergeAttribution } from "../attribution";
const request = (address: unknown, extra: Record<string, unknown> = {}) =>
  new Request("https://saunahat.co.za/api/checkout", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://saunahat.co.za" },
    body: JSON.stringify({
      email: "buyer@example.com",
      cart: { green: 1 },
      address: {
        line1: "12 Loop Street",
        city: "Cape Town",
        province: "Western Cape",
        postalCode: "8001",
        ...(address as object),
      },
      shippingMethod: "aramex",
      ...extra,
    }),
  });
beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllEnvs());
it("fences financial-ledger cutover before stock holds, rate counters or provider initialization", async () => {
  vi.stubEnv("COUPONS_PAUSED", "true");
  const response = await POST(request({ phone: "0837875826" }));
  expect(response.status).toBe(503);
  expect(reservePurchase).not.toHaveBeenCalled();
  expect(limitCheckout).not.toHaveBeenCalled();
  expect(initializeTransaction).not.toHaveBeenCalled();
});
it("fences a paused voucher ledger before creating stock holds", async () => {
  vi.stubEnv("VOUCHERS_PAUSED", "true");
  expect((await POST(request({ phone: "0837875826" }))).status).toBe(503);
  expect(reservePurchase).not.toHaveBeenCalled();
  expect(limitCheckout).not.toHaveBeenCalled();
  expect(initializeTransaction).not.toHaveBeenCalled();
});
it("fences paused inventory before allocating stock, reserving discounts or contacting Paystack", async () => {
  vi.stubEnv("INVENTORY_PAUSED", "true");
  expect((await POST(request({ phone: "0837875826" }))).status).toBe(503);
  expect(reservePurchase).not.toHaveBeenCalled();
  expect(reserveCheckoutLedgers).not.toHaveBeenCalled();
  expect(limitCheckout).not.toHaveBeenCalled();
  expect(initializeTransaction).not.toHaveBeenCalled();
});
function selectSQLInventory() {
  Object.entries({
    INVENTORY_STORE: "postgres",
    ORDER_STORE: "postgres",
    PAYSTACK_EVENT_STORE: "postgres",
    FOLLOWUP_STORE: "postgres",
    COUPON_STORE: "postgres",
    VOUCHER_STORE: "postgres",
    CART_EMAIL_STORE: "postgres",
    PAYSTACK_SECRET_KEY: "sk_test_synthetic",
    VERCEL_ENV: "",
  }).forEach(([k, v]) => vi.stubEnv(k, v));
}
it("reserves stock and discounts together before provider initialization in SQL mode", async () => {
  selectSQLInventory();
  vi.mocked(reserveCheckoutLedgers).mockResolvedValue({
    reserved: true,
    voucher: { id: "a".repeat(64), amount: 50 },
  });
  expect(
    (await POST(request({ phone: "0837875826" }, { voucherCode: "SMELT-SYNTHETIC000" }))).status,
  ).toBe(200);
  expect(reserveCheckoutLedgers).toHaveBeenCalledOnce();
  expect(reservePurchase).not.toHaveBeenCalled();
  expect(reserveVoucher).not.toHaveBeenCalled();
  expect(vi.mocked(reserveCheckoutLedgers).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(initializeTransaction).mock.invocationCallOrder[0],
  );
});
it("does not initialize a payment after the shared stock/discount transaction rejects", async () => {
  selectSQLInventory();
  vi.mocked(reserveCheckoutLedgers).mockRejectedValue(new AppError("Synthetic rejection", 409));
  expect((await POST(request({ phone: "0837875826" }))).status).toBe(409);
  expect(initializeTransaction).not.toHaveBeenCalled();
  expect(reservePurchase).not.toHaveBeenCalled();
});
it("rejects mixed cart/voucher authorities before reserving stock", async () => {
  vi.stubEnv("VOUCHER_STORE", "postgres");
  vi.stubEnv("CART_EMAIL_STORE", "redis");
  expect((await POST(request({ phone: "0837875826" }))).status).toBe(503);
  expect(reservePurchase).not.toHaveBeenCalled();
  expect(initializeTransaction).not.toHaveBeenCalled();
});
it.each([null, [], "invalid"])(
  "rejects invalid JSON shape before reserving stock: %j",
  async (body) => {
    const response = await POST(
      new Request("https://saunahat.co.za/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://saunahat.co.za" },
        body: JSON.stringify(body),
      }),
    );
    expect(response.status).toBe(400);
    expect(reservePurchase).not.toHaveBeenCalled();
  },
);
it("requires a complete server-side delivery address", async () => {
  expect((await POST(request({}, { address: { phone: "0837875826" } }))).status).toBe(400);
  expect(reservePurchase).not.toHaveBeenCalled();
});
it("rate limits before reserving stock or initializing a payment", async () => {
  vi.mocked(limitCheckout).mockRejectedValueOnce(new AppError("Too many payment attempts.", 429));
  const response = await POST(request({ phone: "0837875826" }));
  expect(response.status).toBe(429);
  expect(response.headers.get("Retry-After")).toBe("900");
  expect(reservePurchase).not.toHaveBeenCalled();
  expect(initializeTransaction).not.toHaveBeenCalled();
});
it("saves bounded attribution with the payment and accepts missing or invalid tracking", async () => {
  const now = Date.now();
  const touch = captureTouch(
    new URL(
      "https://saunahat.co.za/product?utm_source=facebook&utm_medium=paid_social&utm_campaign=october",
    ),
    "",
    now,
  )!;
  const attribution = mergeAttribution(null, touch, now)!;
  const response = await POST(
    request(
      { phone: "0837875826" },
      {
        attribution: {
          ...attribution,
          email: "should-not-be-stored",
          lastTouch: {
            ...touch,
            landingPath: "/checkout/recover/private-token?email=secret",
            campaign: "a".repeat(500),
            secret: "private",
          },
        },
      },
    ),
  );
  expect(response.status).toBe(200);
  const metadata = vi.mocked(initializeTransaction).mock.calls.at(-1)![0].metadata!;
  expect(metadata.attribution).toMatchObject({
    firstTouch: { source: "facebook" },
    lastTouch: { landingPath: "/checkout/recover", campaign: "a".repeat(160) },
  });
  expect(JSON.stringify(metadata.attribution)).not.toMatch(/private|should-not-be-stored|secret/);
  for (const invalid of [
    undefined,
    { version: 1 },
    mergeAttribution(
      null,
      captureTouch(
        new URL("https://saunahat.co.za/product"),
        "",
        now - ATTRIBUTION_WINDOW_MS - 1000,
      ),
      now - ATTRIBUTION_WINDOW_MS - 1000,
    ),
  ]) {
    expect((await POST(request({ phone: "0837875826" }, { attribution: invalid }))).status).toBe(
      200,
    );
    expect(vi.mocked(initializeTransaction).mock.calls.at(-1)![0].metadata?.attribution).toBeNull();
  }
});
it("rejects missing or whitespace-only phone numbers before creating a payment", async () => {
  for (const phone of [undefined, "", "   "]) {
    expect((await POST(request({ phone }))).status).toBe(400);
  }
  expect(initializeTransaction).not.toHaveBeenCalled();
});
it("keeps the phone and optional company/estate name in Paystack shipping metadata", async () => {
  expect((await POST(request({ phone: " 0837875826 ", company: " Oak Estate " }))).status).toBe(
    200,
  );
  expect(initializeTransaction).toHaveBeenCalledWith(
    expect.objectContaining({
      metadata: expect.objectContaining({
        shippingAddress: expect.objectContaining({ phone: "0837875826", company: "Oak Estate" }),
      }),
    }),
  );
  expect((await POST(request({ phone: "0837875826" }))).status).toBe(200);
});
it("refuses checkout before Paystack when the requested colour is unavailable", async () => {
  vi.mocked(reservePurchase).mockResolvedValueOnce({ reserved: false });
  const response = await POST(request({ phone: "0837875826" }));
  expect(response.status).toBe(409);
  expect((await response.json()).error).toContain("Availability has changed");
  expect(initializeTransaction).not.toHaveBeenCalled();
});
it("reserves a personal review voucher and sends only the discounted amount to Paystack", async () => {
  const response = await POST(
    request({ phone: "0837875826" }, { voucherCode: "SMELT-ABCDEFGHIJKL" }),
  );
  expect(response.status).toBe(200);
  expect(reserveVoucher).toHaveBeenCalledWith(
    "SMELT-ABCDEFGHIJKL",
    "buyer@example.com",
    "smeltp-00000000-0000-4000-8000-000000000000",
    1,
  );
  expect(initializeTransaction).toHaveBeenCalledWith(
    expect.objectContaining({
      amount: 490,
      metadata: expect.objectContaining({ voucher: { id: "a".repeat(64), amount: 50 } }),
    }),
  );
});
it("uses the server-sanitized combined hat count when reserving a coupon", async () => {
  const response = await POST(
    request(
      { phone: "0837875826" },
      { voucherCode: "SMELT100", cart: { green: 1, cream: 1 }, hatCount: 999 },
    ),
  );
  expect(response.status).toBe(200);
  expect(reserveVoucher).toHaveBeenCalledWith(
    "SMELT100",
    "buyer@example.com",
    expect.any(String),
    2,
  );
});
it("rejects cross-origin attempts before holding stock", async () => {
  const response = await POST(
    new Request("https://saunahat.co.za/api/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://other.example" },
      body: "{}",
    }),
  );
  expect(response.status).toBe(403);
  expect(reservePurchase).not.toHaveBeenCalled();
});

it.each([
  { green: 1, cream: 0 },
  { green: 0, cream: 1 },
  { green: 2, cream: 0 },
  { green: 1, cream: 1 },
  { green: 0, cream: 2 },
])("charges shipping by total hat count for %o", async (cart) => {
  const response = await POST(
    request({ phone: "0837875826" }, { cart, amount: 1, pricingVersion: "hat-bundles-v2" }),
  );
  expect(response.status).toBe(200);
  expect(initializeTransaction).toHaveBeenLastCalledWith(
    expect.objectContaining({
      amount: cart.green + cart.cream === 1 ? 540 : 900,
      metadata: expect.objectContaining({ pricingVersion: PRICING_VERSION }),
    }),
  );
});

it.each([3, 4, 5, 6, 8])(
  "initializes the %i-hat bundle server-side for every colour mix",
  async (qty) => {
    const total = qty * 400;
    for (let green = 0; green <= qty; green++) {
      const cart = { green, cream: qty - green };
      const response = await POST(
        request({ phone: "0837875826" }, { cart, amount: 1, pricingVersion: "forged" }),
      );
      expect(response.status).toBe(200);
      expect(reservePurchase).toHaveBeenLastCalledWith(cart, expect.any(String), undefined);
      expect(initializeTransaction).toHaveBeenLastCalledWith(
        expect.objectContaining({
          amount: total,
          metadata: expect.objectContaining({
            cart,
            unitPrice: 450,
            pricingVersion: PRICING_VERSION,
          }),
        }),
      );
    }
  },
);
it("applies the server-validated voucher after the mixed bundle discount", async () => {
  const response = await POST(
    request(
      { phone: "0837875826" },
      { cart: { green: 2, cream: 2 }, voucherCode: "SMELT-ABCDEFGHIJKL" },
    ),
  );
  expect(response.status).toBe(200);
  expect(initializeTransaction).toHaveBeenLastCalledWith(expect.objectContaining({ amount: 1550 }));
});

it("records the server-reserved November preorder promise with payment metadata", async () => {
  const quantities = { green: 1, cream: 0 };
  const consent = { accepted: true, batch: "2026-11-30", quantities };
  const preorder = {
    batch: "2026-11-30",
    arrival: "30 November 2026",
    timing: "dispatch" as const,
    quantities,
  };
  vi.mocked(reservePurchase).mockResolvedValueOnce({ reserved: true, preorder });
  expect((await POST(request({ phone: "0837875826" }, { preorderConsent: consent }))).status).toBe(
    200,
  );
  expect(reservePurchase).toHaveBeenLastCalledWith(quantities, expect.any(String), consent);
  expect(initializeTransaction).toHaveBeenLastCalledWith(
    expect.objectContaining({
      amount: 540,
      metadata: expect.objectContaining({
        preorder,
        unitPrice: 450,
        pricingVersion: PRICING_VERSION,
      }),
    }),
  );
});
it("does not initialize a payment when consent or preorder availability is rejected", async () => {
  vi.mocked(reservePurchase).mockResolvedValueOnce({ reserved: false });
  expect((await POST(request({ phone: "0837875826" }))).status).toBe(409);
  expect(initializeTransaction).not.toHaveBeenCalled();
});
