import { adminStore } from "./admin/store";
import { CUSTOMER_QUEUE, followupRecordKey, type FollowupLead } from "./checkout/checkoutFollowup";
import { assertFollowupsWritable, followupStore, sqlFollowups } from "./followupPersistence";

// Cart campaigns/vouchers remain Redis-owned in this slice. Their durable
// campaign/receipt write always precedes a SQL queue update. If that update fails,
// the next worker observes the saved terminal state/nextDue/accepted receipt;
// it cannot recreate a voucher or resend a completed step.
export async function customerFollowupDue(at: number) {
  if (followupStore() === "postgres") return (await sqlFollowups()).due("customer", at);
  return adminStore().zrange<string[]>(CUSTOMER_QUEUE, 0, at, {
    byScore: true,
    offset: 0,
    count: 10,
  });
}
export async function getCustomerFollowup(id: string) {
  if (followupStore() === "postgres") return (await sqlFollowups()).get(id);
  return adminStore().get<FollowupLead>(followupRecordKey(id));
}
export async function removeCustomerFollowup(id: string) {
  assertFollowupsWritable();
  if (followupStore() === "postgres") return (await sqlFollowups()).remove("customer", id);
  await adminStore().zrem(CUSTOMER_QUEUE, id);
}
export async function scheduleCustomerFollowup(id: string, at: number) {
  assertFollowupsWritable();
  if (followupStore() === "postgres") return (await sqlFollowups()).schedule("customer", id, at);
  await adminStore().zadd(CUSTOMER_QUEUE, { member: id, score: at });
}
