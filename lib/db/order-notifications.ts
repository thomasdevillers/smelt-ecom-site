import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { paymentObservationTime } from "./payment-observations";
import { orderNotificationIdentity } from "../orderNotificationPersistence";
import {
  ORDER_NOTIFICATION_RETRY_WINDOW,
  type OrderNotificationAudience,
  type OrderNotificationMessage,
} from "../orderNotificationTypes";
import * as s from "./schema";
import { AdminError } from "../admin/store";

type Database = PgDatabase<PgQueryResultHKT, typeof s>;
export type OrderNotificationJob = typeof s.orderNotificationJobs.$inferSelect;
export interface NotificationOrder {
  reference: string;
  amountMinor: number;
  currency: string;
  email: string;
}
export function orderNotificationDomain(
  db: Database,
  environment: "live" | "test",
  clock?: () => Date,
) {
  const now = (tx: Database) =>
    clock ? Promise.resolve(clock().toISOString()) : paymentObservationTime(tx);
  const identity = (id: string) =>
    and(eq(s.orderNotificationJobs.environment, environment), eq(s.orderNotificationJobs.id, id));
  const owned = (job: OrderNotificationJob) =>
    and(
      identity(job.id),
      eq(s.orderNotificationJobs.state, "sending"),
      eq(s.orderNotificationJobs.leaseToken, job.leaseToken!),
    );
  return {
    async receipts(ids: string[]) {
      if (!ids.length) return [];
      return db
        .select()
        .from(s.orderNotificationJobs)
        .where(
          and(
            eq(s.orderNotificationJobs.environment, environment),
            inArray(s.orderNotificationJobs.id, ids),
          ),
        );
    },
    async enqueue(
      order: NotificationOrder,
      messages: { audience: OrderNotificationAudience; message: OrderNotificationMessage }[],
    ) {
      if (!messages.length) return { queued: 0 };
      if (new Set(messages.map((row) => row.audience)).size !== messages.length)
        throw new Error("notification_duplicate_audience");
      return db.transaction(async (tx) => {
        const at = await now(tx);
        const [stored] = await tx
          .select()
          .from(s.orders)
          .where(
            and(eq(s.orders.environment, environment), eq(s.orders.reference, order.reference)),
          )
          .for("update");
        if (
          !stored ||
          stored.paymentStatus !== "success" ||
          stored.paymentReview !== "clear" ||
          stored.amountMinor !== order.amountMinor ||
          stored.currency !== order.currency ||
          stored.customerEmail !== order.email ||
          !stored.paidAt
        )
          throw new Error("order_confirmation_payment_state_mismatch");
        const age = Date.parse(at) - Date.parse(stored.paidAt);
        if (!Number.isFinite(age) || age < 0 || age >= 86_400_000)
          throw new Error("order_confirmation_historical_payment_requires_review");
        let queued = 0;
        for (const row of messages) {
          const key = orderNotificationIdentity(order.reference, row.audience);
          const [existing] = await tx
            .select()
            .from(s.orderNotificationJobs)
            .where(identity(key.id));
          if (existing) {
            if (existing.state === "manual_review")
              throw new Error("order_confirmation_manual_review_required");
            continue; // First frozen message/provider acceptance always wins.
          }
          if (
            !row.message.from ||
            !row.message.to ||
            !row.message.subject ||
            !row.message.text ||
            !row.message.html ||
            (row.audience === "customer" && row.message.to.trim().toLowerCase() !== order.email)
          )
            throw new Error("order_confirmation_invalid_message");
          await tx.insert(s.orderNotificationJobs).values({
            ...key,
            environment,
            orderReference: order.reference,
            state: "queued",
            message: row.message,
            firstAttemptAt: at,
            deadlineAt: new Date(Date.parse(at) + ORDER_NOTIFICATION_RETRY_WINDOW).toISOString(),
            availableAt: at,
            recordedAt: at,
          });
          queued++;
        }
        // Business workflow state and both recipient jobs commit together.
        if (queued)
          await tx
            .update(s.orders)
            .set({
              notificationRequestedAt: stored.notificationRequestedAt ?? at,
            })
            .where(
              and(eq(s.orders.environment, environment), eq(s.orders.reference, order.reference)),
            );
        return { queued };
      });
    },
    async claim(): Promise<OrderNotificationJob | null> {
      return db.transaction(async (tx) => {
        const at = await now(tx);
        // A worker may have died after Resend accepted. Never recycle its lease
        // into an automatic second send, even with the same idempotency key.
        await tx
          .update(s.orderNotificationJobs)
          .set({
            state: "manual_review",
            reason: "expired-lease-outcome-unknown",
            leaseToken: null,
            leaseUntil: null,
          })
          .where(
            and(
              eq(s.orderNotificationJobs.environment, environment),
              eq(s.orderNotificationJobs.state, "sending"),
              lte(s.orderNotificationJobs.leaseUntil, at),
            ),
          );
        await tx
          .update(s.orderNotificationJobs)
          .set({ state: "manual_review", reason: "original-retry-window-expired" })
          .where(
            and(
              eq(s.orderNotificationJobs.environment, environment),
              inArray(s.orderNotificationJobs.state, ["queued", "retry"]),
              lte(s.orderNotificationJobs.deadlineAt, at),
            ),
          );
        const [job] = await tx
          .select()
          .from(s.orderNotificationJobs)
          .where(
            and(
              eq(s.orderNotificationJobs.environment, environment),
              inArray(s.orderNotificationJobs.state, ["queued", "retry"]),
              lte(s.orderNotificationJobs.availableAt, at),
            ),
          )
          .orderBy(asc(s.orderNotificationJobs.availableAt), asc(s.orderNotificationJobs.id))
          .limit(1)
          .for("update", { skipLocked: true });
        if (!job) return null;
        const [order] = job.orderReference
          ? await tx
              .select()
              .from(s.orders)
              .where(
                and(
                  eq(s.orders.environment, environment),
                  eq(s.orders.reference, job.orderReference),
                ),
              )
          : [];
        if (
          !order ||
          order.paymentStatus !== "success" ||
          order.paymentReview !== "clear" ||
          !job.message ||
          job.attempts >= 10 ||
          !job.deadlineAt ||
          Date.parse(job.deadlineAt) <= Date.parse(at)
        ) {
          await tx
            .update(s.orderNotificationJobs)
            .set({ state: "manual_review", reason: "payment-or-job-needs-review" })
            .where(identity(job.id));
          return null;
        }
        return (
          await tx
            .update(s.orderNotificationJobs)
            .set({
              state: "sending",
              attempts: job.attempts + 1,
              leaseToken: randomUUID(),
              leaseUntil: new Date(Date.parse(at) + 120_000).toISOString(),
              reason: null,
            })
            .where(identity(job.id))
            .returning()
        )[0];
      });
    },
    async accepted(job: OrderNotificationJob, providerId: string) {
      if (!providerId) throw new Error("order_confirmation_missing_provider_id");
      const at = await now(db);
      const rows = await db
        .update(s.orderNotificationJobs)
        .set({
          state: "accepted",
          providerId,
          acceptedAt: at,
          message: null,
          leaseToken: null,
          leaseUntil: null,
          reason: null,
        })
        .where(owned(job))
        .returning({ id: s.orderNotificationJobs.id });
      if (!rows.length) {
        const [stored] = await db.select().from(s.orderNotificationJobs).where(identity(job.id));
        if (stored?.state === "accepted" && stored.providerId === providerId) return;
        throw new Error("order_confirmation_lease_lost");
      }
    },
    async failed(job: OrderNotificationJob, retryable: boolean, reason: string) {
      const at = await now(db);
      const next =
        Date.parse(at) + Math.min(60_000 * 2 ** Math.max(job.attempts - 1, 0), 3_600_000);
      const retry =
        retryable && job.attempts < 10 && job.deadlineAt && next < Date.parse(job.deadlineAt);
      const rows = await db
        .update(s.orderNotificationJobs)
        .set({
          state: retry ? "retry" : "manual_review",
          availableAt: retry ? new Date(next).toISOString() : job.availableAt,
          leaseToken: null,
          leaseUntil: null,
          reason,
        })
        .where(owned(job))
        .returning({ id: s.orderNotificationJobs.id });
      if (!rows.length) throw new Error("order_confirmation_lease_lost");
      return retry ? "retry" : "manual_review";
    },
    async counts() {
      const rows = await db
        .select({ state: s.orderNotificationJobs.state, count: sql<number>`count(*)::integer` })
        .from(s.orderNotificationJobs)
        .where(eq(s.orderNotificationJobs.environment, environment))
        .groupBy(s.orderNotificationJobs.state);
      return Object.fromEntries(rows.map((row) => [row.state, row.count]));
    },
    async page(page: number, state: OrderNotificationJob["state"]) {
      if (
        !Number.isSafeInteger(page) ||
        page < 1 ||
        page > 100000 ||
        !["queued", "sending", "retry", "accepted", "manual_review"].includes(state)
      )
        throw new AdminError("Invalid notification filter.");
      const where = and(
        eq(s.orderNotificationJobs.environment, environment),
        eq(s.orderNotificationJobs.state, state),
      );
      const [totals] = await db
        .select({ total: sql<number>`count(*)::integer` })
        .from(s.orderNotificationJobs)
        .where(where);
      const jobs = await db
        .select({
          id: s.orderNotificationJobs.id,
          audience: s.orderNotificationJobs.audience,
          orderReference: s.orderNotificationJobs.orderReference,
          state: s.orderNotificationJobs.state,
          providerId: s.orderNotificationJobs.providerId,
          attempts: s.orderNotificationJobs.attempts,
          deadlineAt: s.orderNotificationJobs.deadlineAt,
          reason: s.orderNotificationJobs.reason,
        })
        .from(s.orderNotificationJobs)
        .where(where)
        .orderBy(asc(s.orderNotificationJobs.recordedAt), asc(s.orderNotificationJobs.id))
        .limit(50)
        .offset((page - 1) * 50);
      return { jobs, total: totals.total, page, pageCount: Math.ceil(totals.total / 50) };
    },
  };
}
