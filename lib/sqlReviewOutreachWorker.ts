import { Resend } from "resend";
import { digest } from "./admin/store";
import { completedOrderDates } from "./orderFulfilment";
import {
  createReviewInvitation,
  hasCurrentReviewInvitation,
  hasReviewForOrder,
} from "./reviewStore";
import {
  assertReviewOutreachWritable,
  reviewOutreachPaused,
  sqlReviewOutreach,
} from "./reviewOutreachPersistence";
import type { ReviewOutreachKind } from "./db/review-outreach";
import type { ReviewOutreachReceipt } from "./reviewOutreachTypes";
import { REVIEW_REQUEST_DELAY_DAYS } from "./reviewOutreachTypes";

export async function deliverSQLReviewOutreach(
  kind: ReviewOutreachKind,
  id: string,
): Promise<ReviewOutreachReceipt> {
  assertReviewOutreachWritable();
  if (!process.env.RESEND_API_KEY) throw Error("review_email_configuration_incomplete");
  const resend = new Resend(process.env.RESEND_API_KEY);
  const domain = await sqlReviewOutreach(),
    row = await domain.claim(kind, id);
  if (!row) throw Error("review_email_busy_or_missing");
  if (row.state === "accepted" || row.state === "terminal") return row.payload;
  if (row.state === "manual_review") throw Error("review_email_manual_review_required");
  if (row.state !== "sending" || !row.message) throw Error("review_email_not_claimed");
  let result;
  try {
    result = await resend.emails.send(row.message, { idempotencyKey: row.idempotencyKey });
  } catch {
    await domain.settle(row, "manual_review");
    throw Error("review_email_manual_review_required");
  }
  if (!result.error && result.data?.id)
    return (await domain.settle(row, "accepted", result.data.id)).payload;
  if (
    result.error &&
    ["rate_limit_exceeded", "daily_quota_exceeded", "concurrent_idempotent_requests"].includes(
      result.error.name,
    )
  ) {
    await domain.settle(row, "retry");
    throw Error("review_email_explicit_rejection");
  }
  await domain.settle(row, "manual_review");
  throw Error("review_email_manual_review_required");
}
export async function processSQLReviewRequests(now = Date.now()) {
  assertReviewOutreachWritable();
  const domain = await sqlReviewOutreach(),
    completed = await completedOrderDates(),
    due = Object.entries(completed)
      .filter(
        ([, date]) =>
          Number.isFinite(Date.parse(date)) &&
          Date.parse(date) <= now - REVIEW_REQUEST_DELAY_DAYS * 86400000,
      )
      .sort((a, b) => a[1].localeCompare(b[1]));
  const counts = { sent: 0, skipped: 0, errors: 0, manual: 0 };
  let attempts = 0;
  const deadline = Date.now() + 180000;
  for (const [reference] of due) {
    if (Date.now() > deadline || reviewOutreachPaused()) break;
    try {
      const id = digest(reference),
        existing = await domain.get("request", id);
      if (existing && ["accepted", "terminal", "manual_review"].includes(existing.state)) continue;
      if (attempts >= 10) break;
      attempts++;
      if (!existing) {
        const reason = (await hasReviewForOrder(reference))
          ? "review_exists"
          : (await hasCurrentReviewInvitation(reference))
            ? "invitation_exists"
            : null;
        if (reason) {
          await domain.skip("request", id, `review-request/${id}`, {
            status: "skipped",
            reason,
            at: new Date(now).toISOString(),
          });
          counts.skipped++;
          continue;
        }
        // Invitation and frozen outreach preparation are one SQL transaction.
        // A crash cannot leave an active invitation with no durable send job.
        await createReviewInvitation(reference, { queueOutreach: true });
      }
      const receipt = await deliverSQLReviewOutreach("request", id);
      if (receipt.status === "accepted") counts.sent++;
    } catch (error) {
      if (error instanceof Error && error.message === "review_email_manual_review_required")
        counts.manual++;
      else counts.errors++;
      // Any sending lease left by a persistence failure is held on expiry,
      // never re-prepared with a new token/body/deadline.
    }
  }
  return counts;
}
