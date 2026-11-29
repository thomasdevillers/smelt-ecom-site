import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, lte, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { digest } from "../admin/store";
import {
  FOLLOWUP_DELAY,
  CUSTOMER_FOLLOWUP_DELAY,
  type FollowupLead,
  type FollowupNotice,
} from "../checkout/checkoutFollowup";
import { paymentObservationTime } from "./payment-observations";
import * as s from "./schema";
type Database = PgDatabase<PgQueryResultHKT, typeof s>;
export type FollowupNoticeRow = typeof s.followupNotices.$inferSelect;
type Kind = "owner" | "customer";
const RETENTION = 10 * 86400000;
export function followupDomain(db: Database, environment: "live" | "test", clock?: () => Date) {
  const now = (tx: Database) =>
    clock ? Promise.resolve(clock().toISOString()) : paymentObservationTime(tx);
  const leadWhere = (id: string) =>
    and(eq(s.followupLeads.environment, environment), eq(s.followupLeads.id, id));
  const dueWhere = (kind: Kind, id: string) =>
    and(
      eq(s.followupDue.environment, environment),
      eq(s.followupDue.kind, kind),
      eq(s.followupDue.id, id),
    );
  const noticeWhere = (emailHash: string) =>
    and(eq(s.followupNotices.environment, environment), eq(s.followupNotices.emailHash, emailHash));
  async function lock(tx: Database, kind: string, id: string) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`followup/${environment}/${kind}/${id}`}, 0))`,
    );
  }
  async function schedule(tx: Database, kind: Kind, id: string, dueAt: number) {
    if (!Number.isSafeInteger(dueAt)) throw new Error("invalid_followup_due_time");
    const value = { environment, kind, id, dueAt: new Date(dueAt).toISOString() };
    await tx
      .insert(s.followupDue)
      .values(value)
      .onConflictDoUpdate({
        target: [s.followupDue.environment, s.followupDue.kind, s.followupDue.id],
        set: { dueAt: value.dueAt },
      });
  }
  return {
    async cleanup() {
      return db.transaction(async (tx) => {
        const at = await now(tx);
        const leads = await tx
          .delete(s.followupLeads)
          .where(
            and(eq(s.followupLeads.environment, environment), lte(s.followupLeads.expiresAt, at)),
          )
          .returning();
        const notices = await tx
          .delete(s.followupNotices)
          .where(
            and(
              eq(s.followupNotices.environment, environment),
              lte(s.followupNotices.expiresAt, at),
            ),
          )
          .returning();
        return { expiredLeads: leads.length, expiredNotices: notices.length };
      });
    },
    async get(id: string) {
      const [row] = await db
        .select()
        .from(s.followupLeads)
        .where(and(leadWhere(id), gt(s.followupLeads.expiresAt, await now(db))));
      return row?.payload ?? null;
    },
    async save(lead: FollowupLead, customerEnabled: boolean) {
      return db.transaction(async (tx) => {
        await lock(tx, "lead", lead.id);
        const at = await now(tx);
        const [row] = await tx.select().from(s.followupLeads).where(leadWhere(lead.id));
        const previous = row && Date.parse(row.expiresAt) > Date.parse(at) ? row.payload : null;
        if (previous && previous.updatedAt > lead.updatedAt) return false;
        const payload = { ...lead };
        if (previous?.email === lead.email) {
          payload.createdAt = previous.createdAt;
          if (previous.ownerClosed || previous.closed) payload.ownerClosed = true;
        }
        await tx
          .insert(s.followupLeads)
          .values({
            environment,
            id: lead.id,
            payload,
            expiresAt: new Date(Date.parse(at) + RETENTION).toISOString(),
          })
          .onConflictDoUpdate({
            target: [s.followupLeads.environment, s.followupLeads.id],
            set: { payload, expiresAt: new Date(Date.parse(at) + RETENTION).toISOString() },
          });
        if (payload.ownerClosed) await tx.delete(s.followupDue).where(dueWhere("owner", lead.id));
        else await schedule(tx, "owner", lead.id, lead.updatedAt + FOLLOWUP_DELAY);
        if (lead.marketingConsent && customerEnabled)
          await schedule(tx, "customer", lead.id, lead.updatedAt + CUSTOMER_FOLLOWUP_DELAY);
        else await tx.delete(s.followupDue).where(dueWhere("customer", lead.id));
        return true;
      });
    },
    async due(kind: Kind, at: number) {
      return (
        await db
          .select({ id: s.followupDue.id })
          .from(s.followupDue)
          .where(
            and(
              eq(s.followupDue.environment, environment),
              eq(s.followupDue.kind, kind),
              lte(s.followupDue.dueAt, new Date(at).toISOString()),
            ),
          )
          .orderBy(asc(s.followupDue.dueAt), asc(s.followupDue.id))
          .limit(10)
      ).map((row) => row.id);
    },
    async schedule(kind: Kind, id: string, at: number) {
      await schedule(db, kind, id, at);
    },
    async remove(kind: Kind, id: string) {
      await db.delete(s.followupDue).where(dueWhere(kind, id));
    },
    async close(lead: FollowupLead) {
      return db.transaction(async (tx) => {
        await lock(tx, "lead", lead.id);
        const [row] = await tx.select().from(s.followupLeads).where(leadWhere(lead.id));
        if (!row) {
          await tx.delete(s.followupDue).where(dueWhere("owner", lead.id));
          return;
        }
        if (row.payload.version !== lead.version) return;
        await tx
          .update(s.followupLeads)
          .set({ payload: { ...row.payload, ownerClosed: true } })
          .where(leadWhere(lead.id));
        await tx.delete(s.followupDue).where(dueWhere("owner", lead.id));
      });
    },
    async claim(lead: FollowupLead, proposed: FollowupNotice): Promise<FollowupNoticeRow | null> {
      return db.transaction(async (tx) => {
        // All claimers take locks in the same order. A concurrent consent/version
        // update cannot be mistaken for the frozen lead used by this attempt.
        await lock(tx, "lead", lead.id);
        const emailHash = digest(lead.email);
        await lock(tx, "notice", emailHash);
        const at = await now(tx),
          ms = Date.parse(at);
        const [current] = await tx
          .select()
          .from(s.followupLeads)
          .where(and(leadWhere(lead.id), gt(s.followupLeads.expiresAt, at)));
        if (
          !current ||
          current.payload.version !== lead.version ||
          current.payload.closed ||
          current.payload.ownerClosed
        )
          return null;
        await tx
          .delete(s.followupNotices)
          .where(and(noticeWhere(emailHash), lte(s.followupNotices.expiresAt, at)));
        let [row] = await tx.select().from(s.followupNotices).where(noticeWhere(emailHash));
        if (!row) {
          if (
            proposed.lead.version !== lead.version ||
            proposed.lead.email !== lead.email ||
            proposed.delivered ||
            !proposed.message.from ||
            !proposed.message.to ||
            !proposed.message.subject ||
            !proposed.message.text
          )
            throw new Error("invalid_followup_notice");
          [row] = await tx
            .insert(s.followupNotices)
            .values({
              environment,
              emailHash,
              // Only brand-new notices use the database observation clock.
              // Existing/imported notices retain their original startedAt.
              payload: { ...proposed, startedAt: ms },
              expiresAt: new Date(ms + RETENTION).toISOString(),
              state: "queued",
              availableAt: at,
              deadlineAt: new Date(ms + 23 * 3600000).toISOString(),
            })
            .returning();
        }
        if (row.state === "accepted" || row.state === "manual_review") return row;
        if (
          (row.state === "sending" && Date.parse(row.leaseUntil!) <= ms) ||
          Date.parse(row.deadlineAt) <= ms
        ) {
          const [held] = await tx
            .update(s.followupNotices)
            .set({
              state: "manual_review",
              reason:
                row.state === "sending" ? "expired_send_lease" : "original_send_window_expired",
              leaseToken: null,
              leaseUntil: null,
            })
            .where(noticeWhere(emailHash))
            .returning();
          return held;
        }
        if (row.state === "sending" || (row.availableAt && Date.parse(row.availableAt) > ms))
          return null;
        const [claimed] = await tx
          .update(s.followupNotices)
          .set({
            state: "sending",
            attempts: row.attempts + 1,
            leaseToken: randomUUID(),
            leaseUntil: new Date(ms + 60000).toISOString(),
          })
          .where(noticeWhere(emailHash))
          .returning();
        return claimed;
      });
    },
    async settle(row: FollowupNoticeRow, outcome: "accepted" | "retry" | "manual_review") {
      return db.transaction(async (tx) => {
        await lock(tx, "notice", row.emailHash);
        const at = await now(tx),
          ms = Date.parse(at);
        const [saved] = await tx
          .update(s.followupNotices)
          .set({
            state: outcome,
            leaseToken: null,
            leaseUntil: null,
            ...(outcome === "accepted"
              ? { payload: { ...row.payload, delivered: true } }
              : {
                  reason:
                    outcome === "retry"
                      ? "explicit_provider_rejection"
                      : "ambiguous_provider_outcome",
                  availableAt: outcome === "retry" ? new Date(ms + 5 * 60000).toISOString() : null,
                }),
          })
          .where(
            and(
              noticeWhere(row.emailHash),
              eq(s.followupNotices.state, "sending"),
              eq(s.followupNotices.leaseToken, row.leaseToken!),
              gt(s.followupNotices.leaseUntil, at),
              gt(s.followupNotices.expiresAt, at),
            ),
          )
          .returning();
        if (!saved) throw new Error("followup_notice_lease_lost");
      });
    },
  };
}
