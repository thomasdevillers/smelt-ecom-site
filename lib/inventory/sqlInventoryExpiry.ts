import { verifyTransaction } from "../payments/paystack";
import { assertCheckoutLedgersWritable, releaseCheckoutLedgers } from "./checkoutLedger";
import { sqlInventory, sqlCheckoutLedger } from "./inventoryPersistence";
import { RESERVATION_TTL_SECONDS } from "./inventory";
export async function expireSQLPurchaseReservations(now = Date.now()) {
  assertCheckoutLedgersWritable();
  await sqlCheckoutLedger(); // Reject isolated local stock ownership before any provider query.
  const domain = await sqlInventory(),
    cutoff = new Date(now - RESERVATION_TTL_SECONDS * 1000).toISOString(),
    due = (await domain.allocations())
      .filter((row) => row.payload.status === "held" && row.payload.createdAt <= cutoff)
      .sort(
        (a, b) =>
          a.payload.createdAt.localeCompare(b.payload.createdAt) ||
          a.reference.localeCompare(b.reference),
      ),
    result = { released: 0, paid: 0, retained: 0 },
    deadline = Date.now() + 150000;
  for (const { reference } of due.slice(0, 100)) {
    if (Date.now() > deadline) break;
    assertCheckoutLedgersWritable();
    try {
      const payment = await verifyTransaction(reference);
      if (payment.reference !== reference) throw Error("inventory_payment_reference_mismatch");
      if (payment.status === "failed" || payment.status === "abandoned") {
        result.released += Number(
          await releaseCheckoutLedgers(reference, undefined, cutoff, new Date(now).toISOString()),
        );
      } else {
        // Successful verification enqueues SQL payment processing; never bypass
        // its durable effect guard or send confirmations from this expiry pass.
        result.retained++;
      }
    } catch {
      result.retained++;
    }
  }
  return result;
}
