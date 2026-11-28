import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { AdminError } from "../admin/store";
import type { RestockSignup } from "../restock";
import type { EmailRestockSignup } from "../restockEmail";
import { restockConfirmationId } from "../restockPersistence";
import { paymentObservationTime } from "./payment-observations";
import type { RestockConfirmationMessage } from "./restock-schema";
import * as s from "./schema";
type Database = PgDatabase<PgQueryResultHKT, typeof s>;
type RequestRow = typeof s.restockRequests.$inferSelect;
export type RestockJob = typeof s.restockConfirmationJobs.$inferSelect;
const WINDOW = 23 * 3600000;
export function restockDomain(db: Database, environment: "live" | "test", clock?: () => Date) {
  const now = (tx: Database) =>
    clock ? Promise.resolve(clock().toISOString()) : paymentObservationTime(tx);
  const jobWhere = (id: string) =>
    and(
      eq(s.restockConfirmationJobs.environment, environment),
      eq(s.restockConfirmationJobs.id, id),
    );
  const owned = (job: RestockJob) =>
    and(
      jobWhere(job.id),
      eq(s.restockConfirmationJobs.state, "sending"),
      eq(s.restockConfirmationJobs.leaseToken, job.leaseToken!),
    );
  async function prepare(
    tx: Database,
    row: RequestRow,
    message: RestockConfirmationMessage,
    at: string,
  ) {
    const payload = row.payload as EmailRestockSignup;
    const id = restockConfirmationId(environment, payload.id, payload.createdAt);
    const [existing] = await tx.select().from(s.restockConfirmationJobs).where(jobWhere(id));
    if (existing) return existing;
    if (payload.confirmation) throw new Error("restock_confirmation_missing_durable_receipt");
    if (
      !message.from ||
      message.to !== payload.email ||
      !message.replyTo ||
      !message.subject ||
      !message.text ||
      !message.html
    )
      throw new Error("restock_confirmation_invalid_message");
    const [job] = await tx
      .insert(s.restockConfirmationJobs)
      .values({
        environment,
        id,
        signupId: row.id,
        state: "queued",
        message,
        firstAttemptAt: at,
        deadlineAt: new Date(Date.parse(at) + WINDOW).toISOString(),
        availableAt: at,
        recordedAt: at,
      })
      .returning();
    await tx
      .update(s.restockRequests)
      .set({
        payload: {
          ...payload,
          confirmation: { status: "pending", startedAt: Date.parse(at), message },
        },
      })
      .where(eq(s.restockRequests.id, row.id));
    return job;
  }
  return {
    async cleanup() {
      const rows = await db
        .delete(s.restockLists)
        .where(
          and(
            eq(s.restockLists.environment, environment),
            lte(s.restockLists.expiresAt, await now(db)),
          ),
        )
        .returning({ sourceKey: s.restockLists.sourceKey });
      return { expiredLists: rows.length };
    },
    async get(sourceKey: string, id: string) {
      const [row] = await db
        .select()
        .from(s.restockRequests)
        .where(
          and(
            eq(s.restockRequests.environment, environment),
            eq(s.restockRequests.sourceKey, sourceKey),
            eq(s.restockRequests.sourceId, id),
          ),
        );
      return row?.payload ?? null;
    },
    async list(sourceKey: string) {
      const at = await now(db);
      const rows = await db
        .select({ payload: s.restockRequests.payload })
        .from(s.restockRequests)
        .innerJoin(
          s.restockLists,
          and(
            eq(s.restockRequests.environment, s.restockLists.environment),
            eq(s.restockRequests.sourceKey, s.restockLists.sourceKey),
          ),
        )
        .where(
          and(
            eq(s.restockRequests.environment, environment),
            eq(s.restockRequests.sourceKey, sourceKey),
            or(
              isNull(s.restockLists.expiresAt),
              sql`${s.restockLists.expiresAt} > ${at}::timestamptz`,
            ),
          ),
        );
      return rows.map((row) => row.payload);
    },
    async save(
      sourceKey: string,
      channel: "whatsapp" | "email",
      payload: RestockSignup | EmailRestockSignup,
      message?: RestockConfirmationMessage,
    ) {
      return db.transaction(async (tx) => {
        const at = await now(tx);
        await tx
          .insert(s.environments)
          .values({ id: environment, paymentMode: environment })
          .onConflictDoNothing();
        const [namespace] = await tx
          .select()
          .from(s.environments)
          .where(eq(s.environments.id, environment));
        if (namespace.paymentMode !== environment) throw new Error("Restock namespace mismatch.");
        await tx
          .insert(s.restockLists)
          .values({ environment, sourceKey, channel })
          .onConflictDoNothing();
        const predicate = and(
          eq(s.restockLists.environment, environment),
          eq(s.restockLists.sourceKey, sourceKey),
        );
        const [list] = await tx.select().from(s.restockLists).where(predicate).for("update");
        if (!list || list.channel !== channel) throw new Error("Restock list mismatch.");
        if (list.expiresAt && Date.parse(list.expiresAt) <= Date.parse(at)) {
          await tx
            .delete(s.restockRequests)
            .where(
              and(
                eq(s.restockRequests.environment, environment),
                eq(s.restockRequests.sourceKey, sourceKey),
              ),
            );
        }
        const where = and(
          eq(s.restockRequests.environment, environment),
          eq(s.restockRequests.sourceKey, sourceKey),
          eq(s.restockRequests.sourceId, payload.id),
        );
        const [existing] = await tx.select().from(s.restockRequests).where(where);
        if (existing) return existing.payload;
        const [count] = await tx
          .select({ count: sql<number>`count(*)::integer` })
          .from(s.restockRequests)
          .where(
            and(
              eq(s.restockRequests.environment, environment),
              eq(s.restockRequests.sourceKey, sourceKey),
            ),
          );
        if (count.count >= 5000)
          throw new AdminError(
            "The waiting list is temporarily unavailable. Please try again later.",
            503,
          );
        const [saved] = await tx
          .insert(s.restockRequests)
          .values({ id: randomUUID(), environment, sourceKey, sourceId: payload.id, payload })
          .returning();
        if (channel === "whatsapp")
          await tx
            .update(s.restockLists)
            .set({ expiresAt: new Date(Date.parse(at) + 90 * 86400000).toISOString() })
            .where(predicate);
        if (channel === "email" && message) await prepare(tx, saved, message, at);
        return saved.payload;
      });
    },
    async prepare(sourceKey: string, id: string, message: RestockConfirmationMessage) {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(s.restockRequests)
          .where(
            and(
              eq(s.restockRequests.environment, environment),
              eq(s.restockRequests.sourceKey, sourceKey),
              eq(s.restockRequests.sourceId, id),
            ),
          )
          .for("update");
        if (!row) throw new AdminError("Signup not found.", 404);
        return prepare(tx, row, message, await now(tx));
      });
    },
    async update(sourceKey: string, id: string, action: "remove" | "notified") {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(s.restockRequests)
          .where(
            and(
              eq(s.restockRequests.environment, environment),
              eq(s.restockRequests.sourceKey, sourceKey),
              eq(s.restockRequests.sourceId, id),
            ),
          )
          .for("update");
        if (!row) return false;
        if (action === "remove") {
          // Keep permanent action identities, not contact/frozen-message data.
          await tx
            .update(s.restockConfirmationJobs)
            .set({
              state: "manual_review",
              message: null,
              leaseToken: null,
              leaseUntil: null,
              reason: "signup-removed",
            })
            .where(
              and(
                eq(s.restockConfirmationJobs.environment, environment),
                eq(s.restockConfirmationJobs.signupId, row.id),
                inArray(s.restockConfirmationJobs.state, [
                  "queued",
                  "sending",
                  "retry",
                  "manual_review",
                ]),
              ),
            );
          await tx.delete(s.restockRequests).where(eq(s.restockRequests.id, row.id));
        } else
          await tx
            .update(s.restockRequests)
            .set({ payload: { ...row.payload, notifiedAt: await now(tx) } })
            .where(eq(s.restockRequests.id, row.id));
        return true;
      });
    },
    async receipt(id: string) {
      const [row] = await db.select().from(s.restockConfirmationJobs).where(jobWhere(id));
      return row ?? null;
    },
    async claim(id?: string): Promise<RestockJob | null> {
      return db.transaction(async (tx) => {
        const at = await now(tx);
        await tx
          .update(s.restockConfirmationJobs)
          .set({
            state: "manual_review",
            leaseToken: null,
            leaseUntil: null,
            reason: "expired-lease-outcome-unknown",
          })
          .where(
            and(
              eq(s.restockConfirmationJobs.environment, environment),
              eq(s.restockConfirmationJobs.state, "sending"),
              lte(s.restockConfirmationJobs.leaseUntil, at),
            ),
          );
        await tx
          .update(s.restockConfirmationJobs)
          .set({ state: "manual_review", reason: "original-retry-window-expired" })
          .where(
            and(
              eq(s.restockConfirmationJobs.environment, environment),
              inArray(s.restockConfirmationJobs.state, ["queued", "retry"]),
              lte(s.restockConfirmationJobs.deadlineAt, at),
            ),
          );
        const [job] = await tx
          .select()
          .from(s.restockConfirmationJobs)
          .where(
            and(
              eq(s.restockConfirmationJobs.environment, environment),
              inArray(s.restockConfirmationJobs.state, ["queued", "retry"]),
              lte(s.restockConfirmationJobs.availableAt, at),
              ...(id ? [eq(s.restockConfirmationJobs.id, id)] : []),
            ),
          )
          .orderBy(asc(s.restockConfirmationJobs.availableAt), asc(s.restockConfirmationJobs.id))
          .limit(1)
          .for("update", { skipLocked: true });
        if (!job) return null;
        const [signup] = job.signupId
          ? await tx.select().from(s.restockRequests).where(eq(s.restockRequests.id, job.signupId))
          : [];
        if (!signup || signup.environment !== environment || !job.message || job.attempts >= 10) {
          await tx
            .update(s.restockConfirmationJobs)
            .set({ state: "manual_review", reason: "signup-or-job-needs-review" })
            .where(jobWhere(job.id));
          return null;
        }
        return (
          await tx
            .update(s.restockConfirmationJobs)
            .set({
              state: "sending",
              leaseToken: randomUUID(),
              leaseUntil: new Date(Date.parse(at) + 120000).toISOString(),
              attempts: job.attempts + 1,
              reason: null,
            })
            .where(jobWhere(job.id))
            .returning()
        )[0];
      });
    },
    async accepted(job: RestockJob, providerId: string) {
      if (!providerId) throw new Error("restock_confirmation_missing_provider_id");
      return db.transaction(async (tx) => {
        const at = await now(tx);
        const [signup] = job.signupId
          ? await tx
              .select()
              .from(s.restockRequests)
              .where(eq(s.restockRequests.id, job.signupId))
              .for("update")
          : [];
        const rows = await tx
          .update(s.restockConfirmationJobs)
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
          .returning();
        if (!rows.length) {
          const [stored] = await tx
            .select()
            .from(s.restockConfirmationJobs)
            .where(jobWhere(job.id));
          if (stored?.state === "accepted" && stored.providerId === providerId) return;
          throw new Error("restock_confirmation_lease_lost");
        }
        if (signup) {
          await tx
            .update(s.restockRequests)
            .set({
              payload: {
                ...(signup.payload as EmailRestockSignup),
                confirmation: { status: "accepted", id: providerId, acceptedAt: at },
              },
            })
            .where(eq(s.restockRequests.id, signup.id));
        }
      });
    },
    async failed(job: RestockJob, retryable: boolean, reason: string) {
      const at = await now(db),
        next = Date.parse(at) + Math.min(60000 * 2 ** Math.max(job.attempts - 1, 0), 3600000);
      const retry =
        retryable && job.attempts < 10 && job.deadlineAt && next < Date.parse(job.deadlineAt);
      const rows = await db
        .update(s.restockConfirmationJobs)
        .set({
          state: retry ? "retry" : "manual_review",
          availableAt: retry ? new Date(next).toISOString() : job.availableAt,
          reason,
          leaseToken: null,
          leaseUntil: null,
        })
        .where(owned(job))
        .returning();
      if (!rows.length) throw new Error("restock_confirmation_lease_lost");
      return retry ? "retry" : "manual_review";
    },
    async counts() {
      const rows = await db
        .select({ state: s.restockConfirmationJobs.state, count: sql<number>`count(*)::integer` })
        .from(s.restockConfirmationJobs)
        .where(eq(s.restockConfirmationJobs.environment, environment))
        .groupBy(s.restockConfirmationJobs.state);
      return Object.fromEntries(rows.map((row) => [row.state, row.count]));
    },
    async receipts(ids: string[]) {
      if (!ids.length) return [];
      return db
        .select({ id: s.restockConfirmationJobs.id, state: s.restockConfirmationJobs.state })
        .from(s.restockConfirmationJobs)
        .where(
          and(
            eq(s.restockConfirmationJobs.environment, environment),
            inArray(s.restockConfirmationJobs.id, ids),
          ),
        );
    },
  };
}
