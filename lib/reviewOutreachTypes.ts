export const REVIEW_REQUEST_DELAY_DAYS = 10;
export type ReviewOutreachMessage = {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
};
export type ReviewOutreachReceipt = (
  | {
      status: "pending";
      startedAt: number;
      message: ReviewOutreachMessage;
      offer?: "manual_refund";
    }
  | { status: "accepted"; id: string; acceptedAt: string }
  | { status: "skipped" | "manual"; reason: string; at: string; previous?: unknown }
) & { campaign?: string };
export type ReviewCampaignReceipt =
  | { status: "accepted"; id: string; acceptedAt: string; campaign: string }
  | {
      status: "pending";
      startedAt: number;
      message: ReviewOutreachMessage;
      offer?: "manual_refund";
    };
export type ReviewCampaignDelivery = { id: string; status: string; checkedAt: string };
