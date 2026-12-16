import { AdminError, adminStore } from "./admin/store";
import type { CustomerCampaignMessage, CustomerCampaignReceipt } from "./customerCampaignTypes";
export function customerCampaignStore(
  env: Record<string, string | undefined> = process.env,
): "redis" | "postgres" {
  const store = env.CUSTOMER_CAMPAIGN_STORE || "redis";
  if (store !== "redis" && store !== "postgres")
    throw new AdminError("Customer campaign storage is invalid.", 503);
  if (store === "postgres") {
    if (env.VERCEL_ENV && env.VERCEL_ENV !== "production")
      throw new AdminError("Customer campaign SQL is disabled in previews.", 503);
    if (env.ORDER_STORE !== "postgres")
      throw new AdminError("Customer campaign SQL requires SQL orders.", 503);
  }
  return store;
}
export function assertCustomerCampaignWritable() {
  customerCampaignStore();
  const value = process.env.CUSTOMER_CAMPAIGNS_PAUSED || "false";
  if (value !== "false" && value !== "true")
    throw new AdminError("Customer campaign pause is invalid.", 503);
  if (value === "true") throw new AdminError("Customer campaigns are temporarily paused.", 503);
}
export async function customerCampaignPersistence(environment: "live" | "test", campaign: string) {
  const prefix = `smelt:customer-thank-you:v1:${environment}:${campaign}`,
    receiptsKey = `${prefix}:recipients`;
  if (customerCampaignStore() === "postgres") {
    const { postgresStore } = await import("./db/client");
    const { customerCampaignDomain } = await import("./db/customer-campaigns");
    const domain = customerCampaignDomain(postgresStore().db, environment, campaign);
    return {
      receipts: () => domain.receipts(),
      attempts: (day: string) => domain.attempts(day),
      claim: (
        hash: string,
        receipt: CustomerCampaignReceipt,
        message: CustomerCampaignMessage,
        day: string,
        _lock: string,
      ) => {
        // Redis lock is only operational coordination; SQL uniqueness/quota
        // serialization remains authoritative even if that lock expires.
        void _lock;
        assertCustomerCampaignWritable();
        return domain.claim(hash, receipt, message, day);
      },
      settle: (hash: string, receipt: CustomerCampaignReceipt) => {
        assertCustomerCampaignWritable();
        return domain.settle(hash, receipt);
      },
    };
  }
  const db = adminStore();
  return {
    receipts: async () =>
      (await db.hgetall<Record<string, CustomerCampaignReceipt>>(receiptsKey)) || {},
    attempts: async (day: string) => Number((await db.get(`${prefix}:attempts:${day}`)) || 0),
    claim: async (
      hash: string,
      receipt: CustomerCampaignReceipt,
      message: CustomerCampaignMessage,
      day: string,
      lock: string,
    ) => {
      assertCustomerCampaignWritable();
      return db.eval<unknown[], number>(
        `
if redis.call('GET', KEYS[3]) ~= ARGV[4] then return -1 end
if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 1 then return 0 end
if ARGV[5] ~= 'christmas_2026' and tonumber(redis.call('GET', KEYS[2]) or '0') >= 75 then return -1 end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
redis.call('INCR', KEYS[2])
redis.call('EXPIRE', KEYS[3], 900)
return 1`,
        [receiptsKey, `${prefix}:attempts:${day}`, `${prefix}:lock`],
        [hash, JSON.stringify({ ...receipt, message }), day, lock, campaign],
      );
    },
    settle: async (hash: string, receipt: CustomerCampaignReceipt) => {
      assertCustomerCampaignWritable();
      await db.hset(receiptsKey, { [hash]: JSON.stringify(receipt) });
    },
  };
}
