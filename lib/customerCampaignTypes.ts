export type CustomerCampaignMessage = { subject: string; text: string; html: string };
export type CustomerCampaignReceipt = {
  email: string;
  references: string[];
  status: "pending" | "accepted" | "rejected";
  startedAt: string;
  acceptedAt?: string;
  emailId?: string;
  error?: string;
  idempotencyKey: string;
  message?: CustomerCampaignMessage;
};
