import { assertInventoryWritable, sqlCheckoutLedger } from "./inventoryPersistence";
import { assertCouponsWritable } from "../couponPersistence";
import { assertVouchersWritable } from "../cartVoucherPersistence";
import { PREORDER_MODE } from "../salesMode";
import { PREORDER_BATCH, PREORDER_ARRIVAL } from "./preorders";
import { discountedCheckoutTotal } from "../checkout/checkoutShared";
import type { CartState } from "../cartReducer";
import type { VoucherMetadata } from "../vouchers";
import type { PreorderDetails } from "./preorders";
export function assertCheckoutLedgersWritable() {
  assertInventoryWritable();
  assertCouponsWritable();
  assertVouchersWritable();
}
export async function reserveCheckoutLedgers(
  cart: CartState,
  reference: string,
  consent: unknown,
  discountCode: unknown,
  email: string,
  shippingMethod: Parameters<typeof discountedCheckoutTotal>[1],
): Promise<{ reserved: boolean; preorder?: PreorderDetails; voucher?: VoucherMetadata }> {
  assertCheckoutLedgersWritable();
  const d = consent as { accepted?: boolean; batch?: string; quantities?: CartState } | undefined,
    accepted = d?.accepted === true && d.batch === PREORDER_BATCH && PREORDER_MODE,
    safe = (n: unknown) =>
      typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 99 ? n : 0,
    result = await (
      await sqlCheckoutLedger()
    ).reserve(
      cart,
      reference,
      PREORDER_MODE,
      {
        green: accepted ? safe(d?.quantities?.green) : 0,
        cream: accepted ? safe(d?.quantities?.cream) : 0,
      },
      typeof discountCode === "string" && discountCode.trim()
        ? { code: discountCode, email }
        : undefined,
      (voucher) => {
        const amount = discountedCheckoutTotal(cart, shippingMethod, voucher?.amount ?? 0);
        return Number.isFinite(amount) && amount > 0;
      },
    );
  return {
    reserved: result.reserved,
    voucher: result.voucher,
    ...(result.preorderGreen + result.preorderCream > 0
      ? {
          preorder: {
            batch: PREORDER_BATCH,
            arrival: PREORDER_ARRIVAL,
            timing: "dispatch" as const,
            quantities: { green: result.preorderGreen, cream: result.preorderCream },
          },
        }
      : {}),
  };
}
export async function commitCheckoutLedgers(
  reference: string,
  cart: CartState,
  voucher: unknown,
  inventoryRequired: boolean,
) {
  assertCheckoutLedgersWritable();
  return (await sqlCheckoutLedger()).commit(reference, cart, voucher, inventoryRequired);
}
export async function releaseCheckoutLedgers(
  reference: string,
  voucher?: unknown,
  cutoff?: string,
  at?: string,
) {
  assertCheckoutLedgersWritable();
  return (await sqlCheckoutLedger()).release(reference, voucher, cutoff, at);
}
