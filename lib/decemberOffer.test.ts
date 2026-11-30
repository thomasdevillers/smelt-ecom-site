import { expect, it } from "vitest";
import { PREORDER_BATCH, parsePreorder, preorderTiming } from "./inventory/preorders";
import { BASE_PRICE, PRICING_VERSION } from "./pricing";
import { checkoutTotal, paidCheckoutTotal } from "./checkout/checkoutShared";
import { cartRecoveryEmail } from "./emails/cartRecovery";
it("charges the live December offer while preserving historical authenticated payment snapshots", () => {
  expect(PREORDER_BATCH).toBe("2026-12-15");
  expect(BASE_PRICE).toBe(550);
  expect([1, 2, 3, 4, 5].map((green) => checkoutTotal({ green, cream: 0 }))).toEqual([
    640, 1100, 1550, 2000, 2500,
  ]);
  expect(paidCheckoutTotal({ green: 5, cream: 0 }, "aramex", 0, 450, PRICING_VERSION)).toBe(2000);
  expect(paidCheckoutTotal({ green: 5, cream: 0 }, "aramex", 0, 450, "hat-bundles-v4")).toBe(2050);
  const november = parsePreorder({
    batch: "2026-11-30",
    arrival: "30 November 2026",
    timing: "dispatch",
    quantities: { green: 1, cream: 0 },
  })!;
  expect(preorderTiming(november)).toContain("30 November 2026");
});
it("does not advertise the superseded R450 price or a nonexistent saving in new December cart messages", () => {
  const message = cartRecoveryEmail({
    step: 0,
    name: "Synthetic",
    items: [{ colour: "green", name: "Forest Green", qty: 1 }],
    recoveryUrl: "https://example.invalid/recovery",
    unsubscribeUrl: "https://example.invalid/unsubscribe",
    voucher: { code: "SMELT-ABCDEFGHIJKL", amount: 50, expiresAt: "2026-12-07T00:00:00.000Z" },
  });
  expect(message.text).toContain("R550 per hat");
  expect(message.text).toContain("15 December");
  expect(message.text).not.toContain("R450");
  expect(message.text).not.toContain("Save R100");
  expect(message.text).not.toContain("regular price R550");
});
