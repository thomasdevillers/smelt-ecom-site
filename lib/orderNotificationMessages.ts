import type { ConfirmedOrder } from "./orderConfirmation";
import type { OrderNotificationAudience, OrderNotificationMessage } from "./orderNotificationTypes";
import { resolvePurchasePreorder } from "./inventory/purchaseStore";
import { ownerOrderEmail } from "./emails/ownerOrder";
import { orderConfirmationEmail } from "./emails/orderConfirmation";
import { sanitizeAddress } from "./address";
import { paidCheckoutTotal, paidUnitPrice, sanitizeCart } from "./checkout/checkoutShared";
import { PRODUCT } from "./product";
import type { CartState } from "./cartReducer";
import {
  bundleDiscount,
  PRICING_VERSION,
  PREORDER_PACK_PRICING_VERSION,
  STOCK_PRICING_VERSION,
  PREVIOUS_PRICING_VERSION,
  LEGACY_PRICING_VERSION,
  formatMoney,
  parseShippingMethod,
} from "./pricing";
import { parseVoucherMetadata } from "./vouchers";
import { parseAttribution } from "./attribution";

export function validateConfirmedOrder(order: ConfirmedOrder) {
  const reference = typeof order.reference === "string" ? order.reference.trim() : "";
  const email = typeof order.email === "string" ? order.email.trim() : "";
  const cart = sanitizeCart(order.cart),
    voucher = parseVoucherMetadata(order.voucher);
  const expectedTotal = paidCheckoutTotal(
    cart,
    order.shippingMethod,
    voucher?.amount ?? 0,
    order.unitPrice,
    order.pricingVersion,
  );
  if (
    !reference ||
    !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(email) ||
    expectedTotal <= 0 ||
    order.currency !== "ZAR" ||
    expectedTotal * 100 !== order.amount
  )
    throw new Error("order_confirmation_invalid_payment_data");
  return { reference, email, cart, voucher, expectedTotal };
}

/** Shared with the Redis sender: same frozen template, recipients and key. */
export async function buildOrderNotificationMessage(
  order: ConfirmedOrder,
  audience: OrderNotificationAudience,
  from: string,
): Promise<OrderNotificationMessage> {
  const { reference, email, cart, voucher, expectedTotal } = validateConfirmedOrder(order);
  const site = new URL(process.env.SITE_URL || "https://saunahat.co.za");
  if (site.protocol !== "https:" || site.username || site.password)
    throw new Error("order_confirmation_invalid_site_url");
  const items = (Object.keys(cart) as Array<keyof CartState>)
    .filter((colour) => cart[colour] > 0)
    .map((colour) => ({ colour, name: PRODUCT.variants[colour].name, qty: cart[colour] }));
  const pricingVersion = typeof order.pricingVersion === "string" ? order.pricingVersion : "";
  const details = {
    reference,
    total: formatMoney(order.amount / 100),
    items,
    preorder: await resolvePurchasePreorder(reference, order.preorder),
    discount: voucher?.amount,
    bundleDiscount: [
      PRICING_VERSION,
      PREORDER_PACK_PRICING_VERSION,
      STOCK_PRICING_VERSION,
      PREVIOUS_PRICING_VERSION,
      LEGACY_PRICING_VERSION,
    ].some((version) => pricingVersion === version)
      ? bundleDiscount(cart.green + cart.cream, paidUnitPrice(order.unitPrice), pricingVersion)
      : 0,
    shippingMethod: parseShippingMethod(order.shippingMethod)!,
    address: order.address ? sanitizeAddress(order.address) : null,
  };
  const message =
    audience === "owner"
      ? ownerOrderEmail({
          ...details,
          email,
          customerName: typeof order.customerName === "string" ? order.customerName.trim() : "",
          paidAt: order.paidAt,
          cart,
          unitPrice: paidUnitPrice(order.unitPrice),
          deliveryFee:
            expectedTotal +
            (voucher?.amount ?? 0) -
            ((cart.green + cart.cream) * paidUnitPrice(order.unitPrice) - details.bundleDiscount),
          attribution: parseAttribution(order.attribution),
          test: !process.env.PAYSTACK_SECRET_KEY?.startsWith("sk_live_"),
        })
      : orderConfirmationEmail(details);
  return {
    from,
    to: audience === "owner" ? "thomasdevilliers100@gmail.com" : email,
    ...(audience === "owner" ? { cc: "marcpape7@icloud.com" } : {}),
    ...message,
  };
}
