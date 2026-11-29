import { randomUUID } from "node:crypto";
import { and, eq, gt, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as s from "./schema";
import type { ReviewOutreachReceipt } from "../reviewOutreachTypes";
import { paymentObservationTime } from "./payment-observations";
type Database = PgDatabase<PgQueryResultHKT, typeof s>;
export type ReviewOutreachRow = typeof s.reviewOutreachReceipts.$inferSelect;
export type ReviewOutreachKind = "request" | "reward";
export function reviewOutreachDomain(
  db: Database,
  environment: "live" | "test",
  clock?: () => Date,
) {
  const now = (tx: Database) =>
    clock ? Promise.resolve(clock().toISOString()) : paymentObservationTime(tx);
  const where = (kind: ReviewOutreachKind, id: string) =>
    and(
      eq(s.reviewOutreachReceipts.environment, environment),
      eq(s.reviewOutreachReceipts.kind, kind),
      eq(s.reviewOutreachReceipts.id, id),
    );
  const lock = (tx: Database, kind: ReviewOutreachKind, id: string) =>
    tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`review-outreach/${environment}/${kind}/${id}`},0))`,
    );
  return {
    async get(kind: ReviewOutreachKind, id: string) {
      const [row] = await db.select().from(s.reviewOutreachReceipts).where(where(kind, id));
      return row ?? null;
    },
    async prepare(
      kind: ReviewOutreachKind,
      id: string,
      idempotencyKey: string,
      proposed: Extract<ReviewOutreachReceipt, { status: "pending" }>,
    ) {
      return db.transaction(async (tx) => {
        await lock(tx, kind, id);
        const [existing] = await tx.select().from(s.reviewOutreachReceipts).where(where(kind, id));
        if (existing) return existing;
        const at = await now(tx),
          ms = Date.parse(at);
        if (
          !id ||
          !idempotencyKey ||
          !proposed.message ||
          !["from", "to", "subject", "text", "html"].every(
            (key) =>
              typeof proposed.message[key as keyof typeof proposed.message] === "string" &&
              proposed.message[key as keyof typeof proposed.message].length,
          ) ||
          (kind === "request" && proposed.offer !== "manual_refund")
        )
          throw Error("invalid_review_outreach_message");
        const payload = { ...proposed, startedAt: ms };
        const [row] = await tx
          .insert(s.reviewOutreachReceipts)
          .values({
            environment,
            kind,
            id,
            idempotencyKey,
            payload,
            state: "queued",
            message: proposed.message,
            firstAttemptAt: at,
            deadlineAt: new Date(ms + 23 * 3600000).toISOString(),
            availableAt: at,
          })
          .returning();
        return row;
      });
    },
    async skip(
      kind: ReviewOutreachKind,
      id: string,
      idempotencyKey: string,
      payload: Extract<ReviewOutreachReceipt, { status: "skipped" | "manual" }>,
    ) {
      return db.transaction(async (tx) => {
        await lock(tx, kind, id);
        await tx
          .insert(s.reviewOutreachReceipts)
          .values({ environment, kind, id, idempotencyKey, payload, state: "terminal" })
          .onConflictDoNothing();
        const [row] = await tx.select().from(s.reviewOutreachReceipts).where(where(kind, id));
        return row;
      });
    },
    async claim(kind: ReviewOutreachKind, id: string) {
      return db.transaction(async (tx) => {
        await lock(tx, kind, id);
        const [row] = await tx.select().from(s.reviewOutreachReceipts).where(where(kind, id));
        if (!row || ["accepted", "terminal", "manual_review"].includes(row.state))
          return row ?? null;
        const at = await now(tx),
          ms = Date.parse(at);
        const reason =
          row.state === "sending" && Date.parse(row.leaseUntil!) <= ms
            ? "expired_send_lease"
            : Date.parse(row.deadlineAt!) <= ms
              ? "original_send_window_expired"
              : kind === "request" &&
                  row.payload.status === "pending" &&
                  row.payload.offer !== "manual_refund"
                ? "review_offer_changed"
                : null;
        if (reason) {
          const [held] = await tx
            .update(s.reviewOutreachReceipts)
            .set({ state: "manual_review", reason, leaseToken: null, leaseUntil: null })
            .where(where(kind, id))
            .returning();
          return held;
        }
        if (row.state === "sending" || Date.parse(row.availableAt!) > ms) return null;
        const [claimed] = await tx
          .update(s.reviewOutreachReceipts)
          .set({
            state: "sending",
            attempts: row.attempts + 1,
            leaseToken: randomUUID(),
            leaseUntil: new Date(ms + 60000).toISOString(),
          })
          .where(where(kind, id))
          .returning();
        return claimed;
      });
    },
    async settle(
      row: ReviewOutreachRow,
      outcome: "accepted" | "retry" | "manual_review",
      providerId?: string,
    ) {
      if (outcome === "accepted" && !providerId) throw Error("review_outreach_missing_provider_id");
      return db.transaction(async (tx) => {
        await lock(tx, row.kind, row.id);
        const at = await now(tx);
        const payload: ReviewOutreachReceipt =
          outcome === "accepted"
            ? {
                status: "accepted",
                id: providerId!,
                acceptedAt: at,
                ...(row.payload.campaign ? { campaign: row.payload.campaign } : {}),
              }
            : row.payload;
        const [saved] = await tx
          .update(s.reviewOutreachReceipts)
          .set({
            state: outcome,
            payload,
            leaseToken: null,
            leaseUntil: null,
            reason:
              outcome === "retry"
                ? "explicit_provider_rejection"
                : outcome === "manual_review"
                  ? "ambiguous_provider_outcome"
                  : null,
            availableAt:
              outcome === "retry" ? new Date(Date.parse(at) + 5 * 60000).toISOString() : null,
          })
          .where(
            and(
              where(row.kind, row.id),
              eq(s.reviewOutreachReceipts.state, "sending"),
              eq(s.reviewOutreachReceipts.leaseToken, row.leaseToken!),
              gt(s.reviewOutreachReceipts.leaseUntil, at),
            ),
          )
          .returning();
        if (!saved) throw Error("review_outreach_lease_lost");
        return saved;
      });
    },
  };
}
