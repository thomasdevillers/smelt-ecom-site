export type OrderNotificationAudience = "customer" | "owner";
export type OrderNotificationMessage = {
  from: string;
  to: string;
  cc?: string;
  subject: string;
  html: string;
  text: string;
};
export const ORDER_NOTIFICATION_RETRY_WINDOW = 23 * 60 * 60 * 1000;
