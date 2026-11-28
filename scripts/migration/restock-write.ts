import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as s from "../../lib/db/schema";
import { canonical } from "./review-custom-plan";
import { sha256 } from "./baseline";
import { ImportConflict } from "./review-custom-write";
import type { RestockImport, RestockPlan } from "./restock-plan";
type Database = PgDatabase<PgQueryResultHKT, typeof s>;
const hash = (value: unknown) => sha256(canonical(value));
const key = (row: RestockImport) => `phase6:restock:${row.environment}:${row.sourceKey}`;
const identity = (row: RestockImport) =>
  and(eq(s.restockLists.environment, row.environment), eq(s.restockLists.sourceKey, row.sourceKey));
const normalize = (value: unknown): unknown => {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(normalize);
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      key === "payload"
        ? item
        : typeof item === "string" && (key.endsWith("At") || key === "leaseUntil")
          ? new Date(item).toISOString()
          : normalize(item),
    ]),
  );
};
async function target(db: Database, row: RestockImport) {
  const [list] = await db.select().from(s.restockLists).where(identity(row));
  const requests = await db
    .select()
    .from(s.restockRequests)
    .where(
      and(
        eq(s.restockRequests.environment, row.environment),
        eq(s.restockRequests.sourceKey, row.sourceKey),
      ),
    );
  const jobIds = row.jobs.map((job) => job.id),
    requestIds = requests.map((value) => value.id);
  const jobs =
    jobIds.length || requestIds.length
      ? await db
          .select()
          .from(s.restockConfirmationJobs)
          .where(
            and(
              eq(s.restockConfirmationJobs.environment, row.environment),
              or(
                ...(jobIds.length ? [inArray(s.restockConfirmationJobs.id, jobIds)] : []),
                ...(requestIds.length
                  ? [inArray(s.restockConfirmationJobs.signupId, requestIds)]
                  : []),
              ),
            ),
          )
      : [];
  return {
    present: !!list,
    record: {
      environment: row.environment,
      sourceKey: row.sourceKey,
      channel: list?.channel,
      expiresAt: list?.expiresAt,
      requests: requests
        .map((value) => ({ id: value.id, sourceId: value.sourceId, payload: value.payload }))
        .sort((a, b) => a.sourceId.localeCompare(b.sourceId)),
      jobs: jobs.sort((a, b) => a.id.localeCompare(b.id)),
    },
  };
}
export async function applyRestockPlan(
  db: Database,
  plan: RestockPlan,
  baseline?: RestockPlan,
  report: (row: { id: string; outcome: string }) => Promise<void> = async () => {},
) {
  if (
    plan.rejected.length ||
    baseline?.rejected.length ||
    (baseline && plan.baselineDigest !== baseline.digest) ||
    baseline?.records.some((old) => !plan.records.some((row) => key(row) === key(old)))
  )
    throw new ImportConflict();
  const counts = { inserted: 0, checkpointed: 0, reconciled: 0 };
  for (const row of plan.records) {
    const outcome = await db.transaction(async (tx) => {
      const id = key(row);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${id}, 0))`);
      const [prior] = await tx
        .select()
        .from(s.migrationImports)
        .where(eq(s.migrationImports.id, id));
      if (prior && prior.targetTable !== "restock_lists") throw new ImportConflict();
      if (prior?.sourceHash === hash(row)) return "checkpointed" as const;
      const old = baseline?.records.find((value) => key(value) === id),
        found = await target(tx, old ?? row);
      if (
        prior
          ? !old ||
            prior.sourceHash !== hash(old) ||
            !found.present ||
            canonical(normalize(found.record)) !== canonical(normalize(old))
          : found.present || found.record.jobs.length
      )
        throw new ImportConflict();
      if (old) {
        if (
          old.requests.some(
            (value) =>
              !row.requests.some(
                (next) =>
                  next.id === value.id && next.payload.createdAt === value.payload.createdAt,
              ),
          ) ||
          old.jobs.some(
            (value) =>
              !row.jobs.some(
                (next) =>
                  next.id === value.id &&
                  (value.state !== "accepted" || canonical(next) === canonical(value)) &&
                  (value.firstAttemptAt === null || next.firstAttemptAt === value.firstAttemptAt) &&
                  (!value.message ||
                    next.state !== "manual_review" ||
                    canonical(next.message) === canonical(value.message)),
              ),
          )
        )
          throw new ImportConflict();
      }
      await tx
        .insert(s.environments)
        .values({ id: row.environment, paymentMode: row.environment })
        .onConflictDoNothing();
      const [namespace] = await tx
        .select()
        .from(s.environments)
        .where(eq(s.environments.id, row.environment));
      if (namespace.paymentMode !== row.environment) throw new ImportConflict();
      await tx
        .insert(s.restockLists)
        .values({
          environment: row.environment,
          sourceKey: row.sourceKey,
          channel: row.channel,
          expiresAt: row.expiresAt,
        })
        .onConflictDoUpdate({
          target: [s.restockLists.environment, s.restockLists.sourceKey],
          set: { expiresAt: row.expiresAt },
        });
      for (const request of row.requests) {
        if (old?.requests.some((value) => value.id === request.id)) {
          const changed = await tx
            .update(s.restockRequests)
            .set({ payload: request.payload })
            .where(
              and(
                eq(s.restockRequests.id, request.id),
                eq(s.restockRequests.environment, row.environment),
                eq(s.restockRequests.sourceKey, row.sourceKey),
              ),
            )
            .returning();
          if (changed.length !== 1) throw new ImportConflict();
        } else
          await tx
            .insert(s.restockRequests)
            .values({ ...request, environment: row.environment, sourceKey: row.sourceKey });
      }
      for (const job of row.jobs) {
        if (old?.jobs.some((value) => value.id === job.id)) {
          const changed = await tx
            .update(s.restockConfirmationJobs)
            .set(job)
            .where(
              and(
                eq(s.restockConfirmationJobs.environment, row.environment),
                eq(s.restockConfirmationJobs.id, job.id),
              ),
            )
            .returning();
          if (changed.length !== 1) throw new ImportConflict();
        } else await tx.insert(s.restockConfirmationJobs).values(job);
      }
      await tx
        .insert(s.migrationImports)
        .values({
          id,
          sourceHash: hash(row),
          archiveChecksum: plan.archiveChecksum,
          targetTable: "restock_lists",
          importedAt: new Date().toISOString(),
        })
        .onConflictDoUpdate({
          target: s.migrationImports.id,
          set: { sourceHash: hash(row), archiveChecksum: plan.archiveChecksum },
        });
      return prior ? ("reconciled" as const) : ("inserted" as const);
    });
    counts[outcome]++;
    await report({ id: key(row), outcome });
  }
  return counts;
}
export async function verifyRestockPlan(db: Database, plan: RestockPlan) {
  if (plan.rejected.length) throw new ImportConflict();
  const mismatches: string[] = [];
  await db.transaction(async (tx) => {
    await tx.execute(sql`set transaction isolation level repeatable read read only`);
    for (const row of plan.records) {
      const found = await target(tx, row);
      if (!found.present || canonical(normalize(found.record)) !== canonical(normalize(row)))
        mismatches.push(key(row));
    }
    const lists = await tx.select().from(s.restockLists);
    for (const row of lists)
      if (
        !plan.records.some(
          (value) => value.environment === row.environment && value.sourceKey === row.sourceKey,
        )
      )
        mismatches.push("unexpected-list");
    const jobs = await tx
      .select({
        environment: s.restockConfirmationJobs.environment,
        id: s.restockConfirmationJobs.id,
      })
      .from(s.restockConfirmationJobs);
    const expected = new Set(
      plan.records.flatMap((row) => row.jobs.map((job) => `${job.environment}:${job.id}`)),
    );
    for (const row of jobs)
      if (!expected.has(`${row.environment}:${row.id}`)) mismatches.push("unexpected-receipt");
  });
  return {
    valid: mismatches.length === 0,
    lists: plan.records.length,
    signups: plan.records.reduce((n, row) => n + row.requests.length, 0),
    accepted: plan.records.reduce(
      (n, row) => n + row.jobs.filter((job) => job.state === "accepted").length,
      0,
    ),
    held: plan.records.reduce(
      (n, row) => n + row.jobs.filter((job) => job.state === "manual_review").length,
      0,
    ),
    mismatches,
  };
}
