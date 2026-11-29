import { Resend } from "resend";
import { cartEmailConfiguration, cartEmailMessage } from "./cartEmailSequence";
import {
  assertCartEmailsWritable,
  cartEmailsPaused,
  sqlCartEmails,
} from "./cartVoucherPersistence";
import { followupsPaused } from "./followupPersistence";
import {
  customerFollowupDue,
  getCustomerFollowup,
  removeCustomerFollowup,
  scheduleCustomerFollowup,
} from "./followupQueue";
import { followupPaymentState } from "./payments/followupPaystack";
const HOUR = 3600000;
const RETRIES = [5 * 60000, 30 * 60000, HOUR, 3 * HOUR, 6 * HOUR];
export async function processSQLCartEmails(now = Date.now()) {
  assertCartEmailsWritable();
  const config = cartEmailConfiguration(),
    resend = new Resend(config.apiKey),
    domain = await sqlCartEmails();
  await domain.cleanup();
  const counts = { sent: 0, suppressed: 0, paid: 0, deferred: 0, manual: 0, errors: 0 },
    deadline = Date.now() + 180000;
  for (const id of await customerFollowupDue(now)) {
    if (Date.now() > deadline || cartEmailsPaused() || followupsPaused()) break;
    let attempted = false;
    try {
      const lead = await getCustomerFollowup(id);
      if (!lead) {
        await domain.pruneMissingLead(id);
        counts.suppressed++;
        continue;
      }
      let campaign = await domain.get(id);
      const suppressed = await domain.suppressed(lead.email);
      if (!lead.marketingConsent || suppressed || (campaign && campaign.email !== lead.email)) {
        if (campaign?.status === "active")
          await domain.stop(campaign, lead.marketingConsent ? "unsubscribed" : "consent_withdrawn");
        else await removeCustomerFollowup(id);
        counts.suppressed++;
        continue;
      }
      if (campaign && campaign.status !== "active") {
        await removeCustomerFollowup(id);
        counts.suppressed++;
        continue;
      }
      const dueAt = campaign?.nextDue ?? lead.updatedAt + HOUR;
      if (now - dueAt >= 23 * HOUR) {
        if (campaign) await domain.stop(campaign, "manual");
        else await removeCustomerFollowup(id);
        counts.manual++;
        continue;
      }
      if (dueAt > now) {
        await scheduleCustomerFollowup(id, dueAt);
        counts.deferred++;
        continue;
      }
      const payment = await followupPaymentState(campaign?.email ?? lead.email, lead.createdAt);
      if (payment === "paid") {
        if (campaign) await domain.stop(campaign, "paid");
        else await removeCustomerFollowup(id);
        counts.paid++;
        continue;
      }
      if (payment === "pending") {
        await scheduleCustomerFollowup(id, now + 30 * 60000);
        counts.deferred++;
        continue;
      }
      campaign ??= await domain.create(lead, (proposed) => cartEmailMessage(proposed, lead));
      const job = await domain.claim(campaign, lead, cartEmailMessage(campaign, lead));
      if (!job) {
        counts.deferred++;
        continue;
      }
      if (job.state === "manual_review") {
        await domain.stop(campaign, "manual");
        counts.manual++;
        continue;
      }
      if (job.state === "accepted") {
        await domain.finalize(campaign, campaign.nextStep);
        continue;
      }
      if (job.state !== "sending" || !job.message) throw Error("cart_email_not_claimed");
      attempted = true;
      let result;
      try {
        result = await resend.emails.send(job.message, { idempotencyKey: job.idempotencyKey });
      } catch {
        await domain.settle(job, "manual_review");
        await domain.stop(campaign, "manual");
        counts.manual++;
        continue;
      }
      if (!result.error && result.data?.id) {
        await domain.settle(job, "accepted", result.data.id);
        await domain.finalize(campaign, campaign.nextStep);
        counts.sent++;
      } else if (
        result.error &&
        ["rate_limit_exceeded", "daily_quota_exceeded", "concurrent_idempotent_requests"].includes(
          result.error.name,
        ) &&
        RETRIES[job.attempts - 1] !== undefined
      ) {
        const delay = RETRIES[job.attempts - 1];
        await domain.settle(job, "retry", undefined, delay);
        await scheduleCustomerFollowup(id, now + delay);
        counts.deferred++;
      } else {
        await domain.settle(job, "manual_review");
        await domain.stop(campaign, "manual");
        counts.manual++;
      }
    } catch {
      counts.errors++;
      // A provider call whose result cannot be persisted leaves a sending lease;
      // expiry holds it permanently. Never reprepare or reset the first window.
      if (!attempted) await scheduleCustomerFollowup(id, now + 5 * 60000);
    }
  }
  return counts;
}
