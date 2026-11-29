import { Resend } from "resend";
import { followupMessage, FOLLOWUP_DELAY } from "./checkoutFollowup";
import { assertFollowupsWritable, followupsPaused, sqlFollowups } from "../followupPersistence";
import { followupPaymentState } from "../payments/followupPaystack";

export async function processSQLFollowups() {
  assertFollowupsWritable();
  const db = await sqlFollowups();
  await db.cleanup();
  const counts = { alerted: 0, suppressed: 0, deferred: 0, errors: 0, manual: 0 };
  const deadline = Date.now() + 180000;
  for (const id of await db.due("owner", Date.now())) {
    if (Date.now() > deadline || followupsPaused()) break;
    let attempted = false;
    try {
      const lead = await db.get(id);
      if (!lead) {
        await db.remove("owner", id);
        continue;
      }
      if (lead.closed || lead.ownerClosed) {
        await db.close(lead);
        counts.suppressed++;
        continue;
      }
      if (lead.updatedAt + FOLLOWUP_DELAY > Date.now()) continue;
      const payment = await followupPaymentState(lead.email, lead.createdAt);
      if (payment === "paid") {
        await db.close(lead);
        counts.suppressed++;
        continue;
      }
      if (payment === "pending") {
        await db.schedule("owner", id, Date.now() + FOLLOWUP_DELAY);
        counts.deferred++;
        continue;
      }
      const row = await db.claim(lead, {
        lead,
        startedAt: Date.now(),
        delivered: false,
        message: {
          from: process.env.ORDER_FROM_EMAIL!,
          to: process.env.CHECKOUT_FOLLOWUP_TO!,
          subject:
            lead.marketingConsent && process.env.CART_EMAIL_SEQUENCE_ENABLED === "true"
              ? "Smelt: automated checkout follow-up queued"
              : "Smelt: checkout ready for personal follow-up",
          text: followupMessage(lead),
        },
      });
      if (!row) {
        counts.deferred++;
        continue;
      }
      if (row.state === "accepted") {
        await db.close(lead);
        counts.suppressed++;
        continue;
      }
      if (row.state === "manual_review") {
        await db.close(lead);
        counts.manual++;
        continue;
      }
      // Mark an attempt before calling the provider. An exception after acceptance
      // can only hold the frozen job, never automatically send it again.
      attempted = true;
      let result;
      try {
        result = await new Resend(process.env.RESEND_API_KEY).emails.send(row.payload.message, {
          idempotencyKey: `checkout-followup/${row.payload.lead.version}`,
        });
      } catch {
        await db.settle(row, "manual_review");
        await db.close(lead);
        counts.manual++;
        continue;
      }
      if (!result.error && result.data?.id) {
        await db.settle(row, "accepted");
        await db.close(lead);
        counts.alerted++;
      } else if (
        result.error &&
        ["rate_limit_exceeded", "daily_quota_exceeded", "concurrent_idempotent_requests"].includes(
          result.error.name,
        )
      ) {
        await db.settle(row, "retry");
        await db.schedule("owner", id, Date.now() + 5 * 60000);
        counts.deferred++;
      } else {
        await db.settle(row, "manual_review");
        await db.close(lead);
        counts.manual++;
      }
    } catch {
      counts.errors++;
      // A failed settlement leaves a sending lease; its expiry becomes manual.
      // Do not recreate a message or reset its original send window.
      if (!attempted) await db.schedule("owner", id, Date.now() + 5 * 60000);
    }
  }
  return counts;
}
