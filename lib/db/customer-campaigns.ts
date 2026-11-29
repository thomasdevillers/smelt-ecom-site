import { and, eq, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as s from "./schema";
import { digest } from "../admin/store";
import type { CustomerCampaignMessage, CustomerCampaignReceipt } from "../customerCampaignTypes";
import { paymentObservationTime } from "./payment-observations";
type Database = PgDatabase<PgQueryResultHKT, typeof s>;
export function customerCampaignDomain(
  db: Database,
  environment: "live" | "test",
  campaign: string,
) {
  if (!/^[a-z0-9_-]{1,80}$/.test(campaign)) throw new Error("invalid_customer_campaign");
  const receiptWhere = (hash: string) =>
    and(
      eq(s.customerCampaignReceipts.environment, environment),
      eq(s.customerCampaignReceipts.campaign, campaign),
      eq(s.customerCampaignReceipts.recipientHash, hash),
    );
  const attemptsWhere = (day: string) =>
    and(
      eq(s.customerCampaignAttempts.environment, environment),
      eq(s.customerCampaignAttempts.campaign, campaign),
      eq(s.customerCampaignAttempts.day, day),
    );
  const idempotency = (hash: string) =>
    `smelt:customer-thank-you:v1:${environment}:${campaign}:${hash}`;
  return {
    async receipts() {
      const rows = await db
        .select()
        .from(s.customerCampaignReceipts)
        .where(
          and(
            eq(s.customerCampaignReceipts.environment, environment),
            eq(s.customerCampaignReceipts.campaign, campaign),
          ),
        );
      return Object.fromEntries(rows.map((row) => [row.recipientHash, row.payload]));
    },
    async attempts(day: string) {
      const [row] = await db.select().from(s.customerCampaignAttempts).where(attemptsWhere(day));
      return row?.attempts ?? 0;
    },
    async claim(
      hash: string,
      receipt: CustomerCampaignReceipt,
      message: CustomerCampaignMessage,
      day: string,
    ) {
      if (
        receipt.status !== "pending" ||
        digest(receipt.email) !== hash ||
        receipt.email !== receipt.email.trim().toLowerCase() ||
        receipt.idempotencyKey !== idempotency(hash) ||
        !Number.isFinite(Date.parse(receipt.startedAt)) ||
        !receipt.references.length ||
        !receipt.references.every((v) => typeof v === "string" && v.length) ||
        !message.subject ||
        !message.text ||
        !message.html
      )
        throw new Error("invalid_customer_campaign_claim");
      return db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`customer-campaign/${environment}/${campaign}`}, 0))`,
        );
        // The sender may run across midnight. Rechecking the DB clock prevents
        // claiming against a stale quota day after preparation/provider reads.
        const at = await paymentObservationTime(tx);
        if (at.slice(0, 10) !== day || receipt.startedAt.slice(0, 10) !== day) return -1;
        const [existing] = await tx
          .select()
          .from(s.customerCampaignReceipts)
          .where(receiptWhere(hash));
        if (existing) return 0; // Pending/rejected are permanent no-replay guards too.
        const [counter] = await tx
          .select()
          .from(s.customerCampaignAttempts)
          .where(attemptsWhere(day));
        if ((counter?.attempts ?? 0) >= 75) return -1;
        await tx
          .insert(s.customerCampaignReceipts)
          .values({
            environment,
            campaign,
            recipientHash: hash,
            idempotencyKey: receipt.idempotencyKey,
            payload: { ...receipt, message },
            message,
          });
        await tx
          .insert(s.customerCampaignAttempts)
          .values({ environment, campaign, day, attempts: 1 })
          .onConflictDoUpdate({
            target: [
              s.customerCampaignAttempts.environment,
              s.customerCampaignAttempts.campaign,
              s.customerCampaignAttempts.day,
            ],
            set: { attempts: sql`${s.customerCampaignAttempts.attempts} + 1` },
          });
        return 1;
      });
    },
    async settle(hash: string, receipt: CustomerCampaignReceipt) {
      if (
        !["accepted", "rejected"].includes(receipt.status) ||
        receipt.idempotencyKey !== idempotency(hash) ||
        digest(receipt.email) !== hash
      )
        throw new Error("invalid_customer_campaign_outcome");
      return db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`customer-campaign/${environment}/${campaign}`}, 0))`,
        );
        const [row] = await tx.select().from(s.customerCampaignReceipts).where(receiptWhere(hash));
        if (
          !row ||
          row.payload.status !== "pending" ||
          row.payload.startedAt !== receipt.startedAt ||
          row.payload.email !== receipt.email ||
          JSON.stringify(row.payload.references) !== JSON.stringify(receipt.references)
        )
          throw new Error("customer_campaign_outcome_conflict");
        await tx
          .update(s.customerCampaignReceipts)
          .set({ payload: receipt })
          .where(receiptWhere(hash));
      });
    },
  };
}
