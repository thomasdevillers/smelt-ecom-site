import { PREORDER_MODE } from "../salesMode";
import { adminStore, AdminError } from "../admin/store";
import { getInventory, RESERVATION_TTL_SECONDS } from "./inventory";
import { verifyTransaction } from "../payments/paystack";
import { paidCheckoutTotal, sanitizeCart } from "../checkout/checkoutShared";
import { parseVoucherMetadata } from "../vouchers";
import { commitCoupon, releaseCoupon } from "../coupons";
import { localStockTest, stockScope } from "./stockEnvironment";
import {
  PREORDER_BATCH,
  LEGACY_PREORDER_BATCH,
  PREORDER_ARRIVAL,
  PREORDER_TIMING,
  parsePreorder,
  REVIEWED_PREORDER_BATCHES,
  type Availability,
  type PreorderDetails,
} from "./preorders";
import type { CartState } from "../cartReducer";
import { paystackEventConfig } from "../payments/paystackEventConfig";
import { assertInventoryWritable, inventoryStore, sqlInventory } from "./inventoryPersistence";
import { assertOrdersWritable } from "../orderPersistence";

const prefix = () => `smelt:preorders:v1:${stockScope()}`;
const stockKey = () => `smelt:inventory:v1:${stockScope()}:available`;
const quotaKey = (batch: string = PREORDER_BATCH) => `${prefix()}:capacity:${batch}`;
const receivedKey = (batch: string = PREORDER_BATCH) => `${prefix()}:received:${batch}`;
// Untagged allocations belong to the original ledger, including stock-only sales.
async function allocationBatch(reference: string): Promise<string> {
  if (inventoryStore() === "postgres")
    return (await (await sqlInventory()).allocation(reference))?.batch ?? LEGACY_PREORDER_BATCH;
  const order = await adminStore().hget<{ batch?: string }>(`${prefix()}:orders`, reference);
  return order?.batch ?? LEGACY_PREORDER_BATCH;
}
function capacity(colour: "GREEN" | "CREAM") {
  const value = Number(process.env[`PREORDER_NOVEMBER_${colour}_CAPACITY`] ?? 100);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
async function seed() {
  await getInventory();
  await adminStore().eval(
    `redis.call('HSETNX', KEYS[1], 'green', ARGV[1]); redis.call('HSETNX', KEYS[1], 'cream', ARGV[2]); return 1`,
    [quotaKey()],
    [capacity("GREEN"), capacity("CREAM")],
  );
}
export async function getAvailability(): Promise<Availability> {
  if (inventoryStore() === "postgres") {
    const { stock, quota } = await (await sqlInventory()).balances();
    return {
      green: PREORDER_MODE ? 0 : stock.green,
      cream: PREORDER_MODE ? 0 : stock.cream,
      preorder: { green: PREORDER_MODE ? quota.green : 0, cream: PREORDER_MODE ? quota.cream : 0 },
      batch: PREORDER_BATCH,
      timing: PREORDER_TIMING,
      localTest: localStockTest(),
    };
  }
  await seed();
  const values = await adminStore().eval<(string | number)[], number[]>(
    `return {tonumber(redis.call('HGET', KEYS[1], 'green')), tonumber(redis.call('HGET', KEYS[1], 'cream')), tonumber(redis.call('HGET', KEYS[2], 'green')), tonumber(redis.call('HGET', KEYS[2], 'cream'))}`,
    [stockKey(), quotaKey()],
    [],
  );
  const open = PREORDER_MODE;
  return {
    green: PREORDER_MODE ? 0 : values[0],
    cream: PREORDER_MODE ? 0 : values[1],
    preorder: { green: open ? values[2] : 0, cream: open ? values[3] : 0 },
    batch: PREORDER_BATCH,
    timing: PREORDER_TIMING,
    localTest: localStockTest(),
  };
}
// Returned stock belongs to paid customers before new checkouts. Run inside the
// same Redis operation as a release/commit so no buyer can take it in between.
const REALLOCATE_PAID = `
local function allocatePaid(stock, quota, orders, received)
  if redis.call('EXISTS', received) == 1 then return 0 end
  local batch = string.match(quota, '(%d%d%d%d%-%d%d%-%d%d)$')
  local waiting = {}
  local rows = redis.call('HGETALL', orders)
  for i = 1, #rows, 2 do
    local d = cjson.decode(rows[i + 1])
    if (not batch or (d.batch or '${LEGACY_PREORDER_BATCH}') == batch) and d.status == 'paid' and (not d.preorderOnly or d.batch == '${PREORDER_BATCH}') and ((d.preorderGreen or 0) > 0 or (d.preorderCream or 0) > 0) then
      table.insert(waiting, {reference=rows[i], allocation=d})
    end
  end
  table.sort(waiting, function(a, b)
    local at = a.allocation.createdAt or ''
    local bt = b.allocation.createdAt or ''
    if at == bt then return a.reference < b.reference end
    return at < bt
  end)
  local moved = 0
  for _, row in ipairs(waiting) do
    local d = row.allocation
    local g = math.min(d.preorderGreen or 0, math.max(0, tonumber(redis.call('HGET', stock, 'green') or '0')))
    local c = math.min(d.preorderCream or 0, math.max(0, tonumber(redis.call('HGET', stock, 'cream') or '0')))
    if g + c > 0 then
      d.originalPreorderGreen = d.originalPreorderGreen or d.preorderGreen
      d.originalPreorderCream = d.originalPreorderCream or d.preorderCream
      d.preorderGreen = (d.preorderGreen or 0) - g
      d.preorderCream = (d.preorderCream or 0) - c
      redis.call('HINCRBY', stock, 'green', -g)
      redis.call('HINCRBY', stock, 'cream', -c)
      redis.call('HINCRBY', quota, 'green', g)
      redis.call('HINCRBY', quota, 'cream', c)
      redis.call('HSET', orders, row.reference, cjson.encode(d))
      moved = moved + g + c
    end
  end
  return moved
end
`;
export const REALLOCATE_PAID_PURCHASES = `${REALLOCATE_PAID}
return allocatePaid(KEYS[1], KEYS[2], KEYS[3], KEYS[4])
`;

// One atomic operation reserves current stock AND future capacity. A consented
// quantity is a ceiling: stock disappearing cannot silently increase a pre-order.
export const RESERVE_PURCHASE = `${REALLOCATE_PAID}
allocatePaid(KEYS[1], KEYS[2], KEYS[3], KEYS[4])
if redis.call('HEXISTS', KEYS[3], ARGV[1]) == 1 then return {0, 0, 0} end
local g = tonumber(redis.call('HGET', KEYS[1], 'green'))
local c = tonumber(redis.call('HGET', KEYS[1], 'cream'))
if ARGV[7] == '1' then g = 0; c = 0 end
local pg = math.max(0, tonumber(ARGV[2]) - g)
local pc = math.max(0, tonumber(ARGV[3]) - c)
if pg > tonumber(ARGV[4]) or pc > tonumber(ARGV[5]) then return {0, 0, 0} end
if pg > tonumber(redis.call('HGET', KEYS[2], 'green')) or pc > tonumber(redis.call('HGET', KEYS[2], 'cream')) then return {0, 0, 0} end
redis.call('HINCRBY', KEYS[1], 'green', -(tonumber(ARGV[2]) - pg))
redis.call('HINCRBY', KEYS[1], 'cream', -(tonumber(ARGV[3]) - pc))
redis.call('HINCRBY', KEYS[2], 'green', -pg)
redis.call('HINCRBY', KEYS[2], 'cream', -pc)
redis.call('HSET', KEYS[3], ARGV[1], cjson.encode({green=tonumber(ARGV[2]), cream=tonumber(ARGV[3]), preorderGreen=pg, preorderCream=pc, status='held', createdAt=ARGV[6], preorderOnly=ARGV[7] == '1', batch=ARGV[8]}))
return {1, pg, pc}
`;
export async function reservePurchase(
  cart: CartState,
  reference: string,
  consent?: unknown,
): Promise<{ reserved: boolean; preorder?: PreorderDetails }> {
  assertOrdersWritable();
  assertInventoryWritable();
  const d = consent as { batch?: string; quantities?: CartState; accepted?: boolean } | undefined;
  const accepted = d?.accepted === true && d.batch === PREORDER_BATCH && PREORDER_MODE;
  const safe = (n: unknown) =>
    typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 99 ? n : 0;
  if (inventoryStore() === "postgres") {
    const result = await (
      await sqlInventory()
    ).reserve(cart, reference, PREORDER_MODE, {
      green: accepted ? safe(d?.quantities?.green) : 0,
      cream: accepted ? safe(d?.quantities?.cream) : 0,
    });
    return {
      reserved: result.reserved,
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
  await seed();
  const r = await adminStore().eval<(string | number)[], number[]>(
    RESERVE_PURCHASE,
    [stockKey(), quotaKey(), `${prefix()}:orders`, `${prefix()}:received:${PREORDER_BATCH}`],
    [
      reference,
      cart.green,
      cart.cream,
      accepted ? safe(d?.quantities?.green) : 0,
      accepted ? safe(d?.quantities?.cream) : 0,
      new Date().toISOString(),
      PREORDER_MODE ? "1" : "0",
      PREORDER_BATCH,
    ],
  );
  return {
    reserved: r[0] === 1,
    ...(r[1] + r[2] > 0
      ? {
          preorder: {
            batch: PREORDER_BATCH,
            arrival: PREORDER_ARRIVAL,
            timing: "dispatch" as const,
            quantities: { green: r[1], cream: r[2] },
          },
        }
      : {}),
  };
}
export const COMMIT_PURCHASE = `${REALLOCATE_PAID}
local raw = redis.call('HGET', KEYS[1], ARGV[1])
if not raw then return 0 end
local d = cjson.decode(raw)
if d.green ~= tonumber(ARGV[2]) or d.cream ~= tonumber(ARGV[3]) then return 0 end
if d.status == 'paid' then
  allocatePaid(KEYS[2], KEYS[3], KEYS[1], KEYS[4])
  return 1
end
if d.status ~= 'held' and d.status ~= 'expired' then return 0 end
-- An old payment link can still accept money. Reacquire its original allocation
-- atomically, without silently converting ready stock into a pre-order.
if d.status == 'expired' then
  local pg = d.preorderGreen or 0
  local pc = d.preorderCream or 0
  if redis.call('EXISTS', KEYS[4]) == 1 then pg = 0; pc = 0 end
  local g = d.green - pg
  local c = d.cream - pc
  if tonumber(redis.call('HGET', KEYS[2], 'green') or '0') < g or tonumber(redis.call('HGET', KEYS[2], 'cream') or '0') < c then return 0 end
  if tonumber(redis.call('HGET', KEYS[3], 'green') or '0') < pg or tonumber(redis.call('HGET', KEYS[3], 'cream') or '0') < pc then return 0 end
  redis.call('HINCRBY', KEYS[2], 'green', -g)
  redis.call('HINCRBY', KEYS[2], 'cream', -c)
  redis.call('HINCRBY', KEYS[3], 'green', -pg)
  redis.call('HINCRBY', KEYS[3], 'cream', -pc)
end
d.status = 'paid'
redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(d))
allocatePaid(KEYS[2], KEYS[3], KEYS[1], KEYS[4])
return 1
`;
export async function commitPurchase(reference: string, cart: CartState) {
  assertOrdersWritable();
  assertInventoryWritable();
  if (inventoryStore() === "postgres") return (await sqlInventory()).commit(reference, cart);
  const batch = await allocationBatch(reference);
  return (
    Number(
      await adminStore().eval(
        COMMIT_PURCHASE,
        [`${prefix()}:orders`, stockKey(), quotaKey(batch), receivedKey(batch)],
        [reference, cart.green, cart.cream],
      ),
    ) === 1
  );
}

export async function batchReceived(batch = PREORDER_BATCH) {
  if (inventoryStore() === "postgres")
    return (await (await sqlInventory()).balances(batch)).quota.received !== null;
  return Boolean(await adminStore().get(`${prefix()}:received:${batch}`));
}

// Allocate ALL promised units before making leftover stock available. Holds
// with an unresolved payment remain covered even when a webhook arrives late.
export const RECEIVE_BATCH = `
if redis.call('EXISTS', KEYS[4]) == 1 then return 0 end
local pg = 0
local pc = 0
for _, raw in ipairs(redis.call('HVALS', KEYS[3])) do
  local d = cjson.decode(raw)
  if (not ARGV[4] or (d.batch or '${LEGACY_PREORDER_BATCH}') == ARGV[4]) and (d.status == 'held' or d.status == 'paid') then
    pg = pg + (d.preorderGreen or 0)
    pc = pc + (d.preorderCream or 0)
  end
end
if pg > tonumber(ARGV[1]) or pc > tonumber(ARGV[2]) then return -1 end
redis.call('HINCRBY', KEYS[1], 'green', tonumber(ARGV[1]) - pg)
redis.call('HINCRBY', KEYS[1], 'cream', tonumber(ARGV[2]) - pc)
redis.call('HSET', KEYS[2], 'green', 0, 'cream', 0)
redis.call('SET', KEYS[4], ARGV[3])
return 1
`;
export async function receiveBatch(green: unknown, cream: unknown) {
  assertOrdersWritable();
  assertInventoryWritable();
  if (
    ![green, cream].every(
      (n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 10000,
    )
  )
    throw new AdminError("Enter the actual received quantity for each colour.");
  if (inventoryStore() === "postgres")
    return (await sqlInventory()).receive(green as number, cream as number);
  await seed();
  const result = Number(
    await adminStore().eval(
      RECEIVE_BATCH,
      [stockKey(), quotaKey(), `${prefix()}:orders`, `${prefix()}:received:${PREORDER_BATCH}`],
      [green as number, cream as number, new Date().toISOString(), PREORDER_BATCH],
    ),
  );
  if (result === -1)
    throw new AdminError(
      "The received batch does not cover existing pre-orders and payment holds. Review the shortfall before releasing stock.",
      409,
    );
  return result === 1;
}

// Releases are atomic with payment commits. Expiry additionally checks the
// cutoff; the caller must verify the provider status before requesting expiry.
const RELEASE_ALLOCATION = `${REALLOCATE_PAID}
local raw = redis.call('HGET', KEYS[3], ARGV[1])
if not raw then return 0 end
local d = cjson.decode(raw)
if d.status ~= 'held' then return 0 end
if ARGV[2] == 'expired' and (not d.createdAt or d.createdAt > ARGV[3]) then return 0 end
if redis.call('EXISTS', KEYS[4]) == 1 then
  redis.call('HINCRBY', KEYS[1], 'green', d.green)
  redis.call('HINCRBY', KEYS[1], 'cream', d.cream)
else
  redis.call('HINCRBY', KEYS[1], 'green', d.green - (d.preorderGreen or 0))
  redis.call('HINCRBY', KEYS[1], 'cream', d.cream - (d.preorderCream or 0))
  redis.call('HINCRBY', KEYS[2], 'green', d.preorderGreen or 0)
  redis.call('HINCRBY', KEYS[2], 'cream', d.preorderCream or 0)
end
d.status = ARGV[2] or 'released'
d.releasedAt = ARGV[4]
redis.call('HSET', KEYS[3], ARGV[1], cjson.encode(d))
allocatePaid(KEYS[1], KEYS[2], KEYS[3], KEYS[4])
return 1
`;
export const RELEASE_REJECTED_PURCHASE = RELEASE_ALLOCATION;
export const EXPIRE_PURCHASE = RELEASE_ALLOCATION;

// For initialization rejection, before a payable link is known to exist.
export async function releaseRejectedPurchase(reference: string) {
  assertOrdersWritable();
  assertInventoryWritable();
  if (inventoryStore() === "postgres") {
    await (await import("./checkoutLedger")).releaseCheckoutLedgers(reference);
    return;
  }
  const batch = await allocationBatch(reference);
  await adminStore().eval(
    RELEASE_REJECTED_PURCHASE,
    [stockKey(), quotaKey(batch), `${prefix()}:orders`, receivedKey(batch)],
    [reference],
  );
}

interface PurchaseAllocation extends CartState {
  batch?: string;
  status: "held" | "paid" | "released" | "expired";
  createdAt: string;
}

// Reconcile before releasing: a missing webhook must not free a paid order.
// Pending payments and provider errors retain their holds for the next run.
export async function expirePurchaseReservations(now = Date.now()) {
  assertOrdersWritable();
  assertInventoryWritable();
  if (inventoryStore() === "postgres")
    return (await import("./sqlInventoryExpiry")).expireSQLPurchaseReservations(now);
  const orders =
    (await adminStore().hgetall<Record<string, PurchaseAllocation>>(`${prefix()}:orders`)) || {};
  const cutoff = new Date(now - RESERVATION_TTL_SECONDS * 1000).toISOString();
  const result = { released: 0, paid: 0, retained: 0 };
  const due = Object.entries(orders).filter(
    ([, order]) => order.status === "held" && Date.parse(order.createdAt) <= Date.parse(cutoff),
  );
  for (let i = 0; i < due.length; i += 5) {
    await Promise.all(
      due.slice(i, i + 5).map(async ([reference, order]) => {
        try {
          const payment = await verifyTransaction(reference);
          if (payment.reference !== reference) throw new Error("Payment reference mismatch");
          if (payment.status === "success") {
            // verifyTransaction durably enqueues the verified payment. The shared
            // SQL-guarded worker owns purchase/notification effects in this mode.
            if (paystackEventConfig().store === "postgres") {
              result.retained++;
              return;
            }
            const cart = sanitizeCart(payment.metadata?.cart);
            const voucher = parseVoucherMetadata(payment.metadata?.voucher);
            if (
              payment.metadata?.inventoryReservation !== reference ||
              cart.green !== order.green ||
              cart.cream !== order.cream ||
              payment.currency !== "ZAR" ||
              payment.amount !==
                paidCheckoutTotal(
                  cart,
                  payment.metadata?.shippingMethod,
                  voucher?.amount ?? 0,
                  payment.metadata?.unitPrice,
                  payment.metadata?.pricingVersion,
                ) *
                  100
            )
              throw new Error("Paid reservation requires reconciliation");
            if (voucher?.kind === "coupon" && !(await commitCoupon(reference, voucher)))
              throw new Error("Coupon requires reconciliation");
            if (await commitPurchase(reference, cart)) {
              result.paid++;
              // The customer may never have returned to the success page and the
              // webhook may be missing, so this can be the only path that learns of
              // the payment. Safe to repeat: confirmations are deduplicated per
              // reference (Redis receipt + Resend idempotency key), so a concurrent
              // webhook or success page never produces a second email. Failures are
              // logged, never thrown, so a mail problem cannot keep the hold open.
              // Dynamic import: orderConfirmation imports this module.
              const { tryOrderConfirmation } = await import("../orderConfirmation");
              await tryOrderConfirmation({
                reference,
                email: payment.customerEmail ?? "",
                customerName: payment.metadata?.customerName,
                paidAt: payment.paidAt,
                amount: payment.amount,
                currency: payment.currency,
                cart,
                address: payment.metadata?.shippingAddress,
                shippingMethod: payment.metadata?.shippingMethod,
                preorder: payment.metadata?.preorder,
                voucher: payment.metadata?.voucher,
                unitPrice: payment.metadata?.unitPrice,
                pricingVersion: payment.metadata?.pricingVersion,
                attribution: payment.metadata?.attribution,
              });
            } else result.retained++;
          } else if (payment.status === "abandoned" || payment.status === "failed") {
            await releaseCoupon(reference);
            result.released += Number(
              await adminStore().eval(
                EXPIRE_PURCHASE,
                [
                  stockKey(),
                  quotaKey(order.batch ?? LEGACY_PREORDER_BATCH),
                  `${prefix()}:orders`,
                  receivedKey(order.batch ?? LEGACY_PREORDER_BATCH),
                ],
                [reference, "expired", cutoff, new Date(now).toISOString()],
              ),
            );
          } else result.retained++;
        } catch (error) {
          result.retained++;
          console.error(
            "Reservation expiry retained hold",
            reference,
            error instanceof Error ? error.message : "Verification failed",
          );
        }
      }),
    );
  }
  return result;
}

export async function purchaseNeedsReview(reference: string) {
  if (!reference.startsWith("smeltp-")) return false;
  if (inventoryStore() === "postgres")
    return (await (await sqlInventory()).allocation(reference))?.status !== "paid";
  const order = await adminStore().hget<PurchaseAllocation>(`${prefix()}:orders`, reference);
  return !order || order.status !== "paid";
}

/** Read-only input for SQL fulfilment filters while allocations remain in Redis. */
export async function fulfilmentAllocationOverrides() {
  if (inventoryStore() === "postgres") {
    const result: Record<string, { green: number; cream: number }> = {};
    for (const { reference, payload: d } of await (await sqlInventory()).allocations())
      if (
        d.status === "paid" &&
        [d.preorderGreen, d.preorderCream].every(
          (n) => Number.isSafeInteger(n) && Number(n) >= 0 && Number(n) <= 99,
        )
      )
        result[reference] = { green: d.preorderGreen!, cream: d.preorderCream! };
    return result;
  }
  const allocations =
    (await adminStore().hgetall<
      Record<string, { status?: string; preorderGreen?: number; preorderCream?: number }>
    >(`${prefix()}:orders`)) || {};
  const result: Record<string, { green: number; cream: number }> = {};
  for (const [reference, value] of Object.entries(allocations)) {
    if (
      value.status === "paid" &&
      [value.preorderGreen, value.preorderCream].every(
        (n) => Number.isSafeInteger(n) && Number(n) >= 0 && Number(n) <= 99,
      )
    )
      result[reference] = { green: value.preorderGreen!, cream: value.preorderCream! };
  }
  return result;
}

// Paystack metadata records the original promise; Redis records later stock
// allocations. Only a paid allocation can shorten that original waiting time.
export async function resolvePurchasePreorder(
  reference: string,
  metadata: unknown,
  forFulfilment = false,
): Promise<PreorderDetails | undefined> {
  const original = parsePreorder(metadata);
  // Keep the promise shown at checkout even when existing stock can ship early.
  // Admin uses the remaining allocation to decide which orders are ready.
  if (original?.batch === PREORDER_BATCH && !forFulfilment) return original;
  if (
    !original ||
    !(REVIEWED_PREORDER_BATCHES as readonly string[]).includes(original.batch) ||
    !reference.startsWith("smeltp-")
  )
    return original;
  const allocation =
    inventoryStore() === "postgres"
      ? await (await sqlInventory()).allocation(reference)
      : await adminStore().hget<
          PurchaseAllocation & { preorderGreen: number; preorderCream: number }
        >(`${prefix()}:orders`, reference);
  if (!allocation || allocation.status !== "paid") return original;
  const { preorderGreen: green, preorderCream: cream } = allocation;
  if (typeof green !== "number" || typeof cream !== "number") return original;
  if (
    ![green, cream].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    green > original.quantities.green ||
    cream > original.quantities.cream
  )
    return original;
  return green + cream > 0 ? { ...original, quantities: { green, cream } } : undefined;
}
