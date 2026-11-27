import { and, eq, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as s from "../../lib/db/schema";
import { canonical } from "./review-custom-plan";
import { sha256 } from "./baseline";
import { ImportConflict } from "./review-custom-write";
import type { NotificationImport, NotificationPlan } from "./notification-plan";
type Database = PgDatabase<PgQueryResultHKT, typeof s>;
const hash = (value: unknown) => sha256(canonical(value));
const key = (row: NotificationImport) => `phase6:order-notifications:${row.environment}:${row.id}`;
const where = (row: NotificationImport) =>
  and(
    eq(s.orderNotificationJobs.environment, row.environment),
    eq(s.orderNotificationJobs.id, row.id),
  );
function exact(
  row: NotificationImport,
  actual: typeof s.orderNotificationJobs.$inferSelect | undefined,
) {
  if (
    !actual ||
    actual.attempts !== 0 ||
    actual.leaseToken !== null ||
    actual.leaseUntil !== null ||
    actual.availableAt !== null
  )
    return false;
  return Object.entries(row).every(([name, value]) => {
    const found = actual[name as keyof typeof actual];
    return name.endsWith("At") && typeof value === "string" && typeof found === "string"
      ? Date.parse(value) === Date.parse(found)
      : canonical(value) === canonical(found);
  });
}
export async function applyNotificationPlan(
  db: Database,
  plan: NotificationPlan,
  baseline?: NotificationPlan,
  report: (row: { id: string; outcome: string }) => Promise<void> = async () => {},
) {
  if (
    plan.rejected.length ||
    baseline?.rejected.length ||
    (baseline && plan.baselineDigest !== baseline.digest)
  )
    throw new ImportConflict();
  for (const environment of new Set(plan.records.map((row) => row.environment))) {
    await db.transaction(async (tx) => {
      await tx
        .insert(s.environments)
        .values({ id: environment, paymentMode: environment })
        .onConflictDoNothing();
      const [namespace] = await tx
        .select()
        .from(s.environments)
        .where(eq(s.environments.id, environment));
      if (namespace.paymentMode !== environment) throw new ImportConflict();
    });
  }
  if (
    baseline &&
    baseline.records.some((old) => !plan.records.some((row) => key(row) === key(old)))
  )
    throw new ImportConflict();
  const counts = { inserted: 0, checkpointed: 0, reconciled: 0 };
  let cursor = 0,
    failure: unknown;
  const worker = async () => {
    while (!failure && cursor < plan.records.length) {
      const row = plan.records[cursor++];
      try {
        const outcome = await db.transaction(async (tx) => {
          const checkpointId = key(row),
            sourceHash = hash(row);
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${checkpointId}, 0))`);
          const [prior] = await tx
            .select()
            .from(s.migrationImports)
            .where(eq(s.migrationImports.id, checkpointId));
          if (prior && prior.targetTable !== "order_notification_jobs") throw new ImportConflict();
          if (prior?.sourceHash === sourceHash) return "checkpointed" as const;
          const [current] = await tx
            .select()
            .from(s.orderNotificationJobs)
            .where(where(row))
            .for("update");
          if (!prior) {
            if (current) throw new ImportConflict();
            await tx
              .insert(s.orderNotificationJobs)
              .values({ ...row, recordedAt: new Date().toISOString() });
          } else {
            const old = baseline?.records.find((value) => key(value) === checkpointId);
            if (
              !old ||
              prior.targetTable !== "order_notification_jobs" ||
              prior.sourceHash !== hash(old) ||
              !exact(old, current) ||
              old.state === "accepted" ||
              row.firstAttemptAt !== old.firstAttemptAt ||
              row.deadlineAt !== old.deadlineAt
            )
              throw new ImportConflict();
            await tx.update(s.orderNotificationJobs).set(row).where(where(row));
          }
          await tx
            .insert(s.migrationImports)
            .values({
              id: checkpointId,
              sourceHash,
              archiveChecksum: plan.archiveChecksum,
              targetTable: "order_notification_jobs",
              importedAt: new Date().toISOString(),
            })
            .onConflictDoUpdate({
              target: s.migrationImports.id,
              set: {
                sourceHash,
                archiveChecksum: plan.archiveChecksum,
                importedAt: new Date().toISOString(),
              },
            });
          return prior ? ("reconciled" as const) : ("inserted" as const);
        });
        counts[outcome]++;
        await report({ id: key(row), outcome });
      } catch (error) {
        failure = error;
        try {
          await report({ id: key(row), outcome: "failed" });
        } catch {
          /* checkpoint remains durable */
        }
      }
    }
  };
  // Bounded independent record transactions. Await every in-flight record even
  // after failure; never leave background writers running after returning.
  await Promise.allSettled(Array.from({ length: Math.min(3, plan.records.length) }, worker));
  if (failure) throw new ImportConflict();
  return counts;
}
export async function verifyNotificationPlan(db: Database, plan: NotificationPlan) {
  if (plan.rejected.length) throw new ImportConflict();
  const mismatches: string[] = [];
  await db.transaction(async (tx) => {
    await tx.execute(sql`set transaction isolation level repeatable read read only`);
    const actual = await tx.select().from(s.orderNotificationJobs);
    const byId = new Map(actual.map((row) => [`${row.environment}:${row.id}`, row]));
    for (const row of plan.records)
      if (!exact(row, byId.get(`${row.environment}:${row.id}`))) mismatches.push(key(row));
    const expected = new Set(plan.records.map((row) => `${row.environment}:${row.id}`));
    for (const row of actual)
      if (!expected.has(`${row.environment}:${row.id}`))
        mismatches.push(`unexpected:${row.environment}:${row.id}`);
  });
  return {
    valid: mismatches.length === 0,
    receipts: plan.records.length,
    accepted: plan.records.filter((row) => row.state === "accepted").length,
    held: plan.records.filter((row) => row.state === "manual_review").length,
    mismatches,
  };
}
