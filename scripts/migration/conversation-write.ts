import { and, asc, eq, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as s from "../../lib/db/schema";
import { canonical } from "./review-custom-plan";
import { sha256 } from "./baseline";
import { ImportConflict } from "./review-custom-write";
import type { ConversationImport, ConversationPlan } from "./conversation-plan";

type Database = PgDatabase<PgQueryResultHKT, typeof s>;
const hash = (value: unknown) => sha256(canonical(value));
const id = (row: ConversationImport) => `phase6:conversations:${row.deployment}:${row.id}`;
const where = (row: ConversationImport) =>
  and(eq(s.hatConversations.deployment, row.deployment), eq(s.hatConversations.id, row.id));
const turnsWhere = (row: ConversationImport) =>
  and(
    eq(s.hatConversationTurns.deployment, row.deployment),
    eq(s.hatConversationTurns.conversationId, row.id),
  );
const meta = ({ turns, sources, ...row }: ConversationImport) => {
  void turns;
  void sources;
  return row;
};
async function exact(tx: Database, row: ConversationImport) {
  const [found] = await tx.select().from(s.hatConversations).where(where(row));
  const turns = await tx
    .select()
    .from(s.hatConversationTurns)
    .where(turnsWhere(row))
    .orderBy(asc(s.hatConversationTurns.sequence));
  return (
    !!found &&
    canonical({
      ...found,
      startedAt: new Date(found.startedAt).toISOString(),
      updatedAt: new Date(found.updatedAt).toISOString(),
      expiresAt: new Date(found.expiresAt).toISOString(),
    }) === canonical(meta(row)) &&
    canonical(turns.map((turn) => turn.payload)) === canonical(row.turns)
  );
}
function safeTransition(before: ConversationImport, after: ConversationImport) {
  if (
    before.firstQuestion !== after.firstQuestion ||
    before.startedAt !== after.startedAt ||
    Date.parse(after.updatedAt) < Date.parse(before.updatedAt) ||
    after.turnCount < before.turnCount
  )
    return false;
  return before.turns.every((turn, index) => {
    const next = after.turns[index];
    if (
      !next ||
      turn.id !== next.id ||
      turn.sequence !== next.sequence ||
      turn.question !== next.question ||
      turn.askedAt !== next.askedAt
    )
      return false;
    return turn.status === "pending" || canonical(turn) === canonical(next);
  });
}
export async function applyConversationPlan(
  db: Database,
  plan: ConversationPlan,
  baseline?: ConversationPlan,
  report: (value: { id: string; outcome: string }) => Promise<void> = async () => {},
) {
  if (
    plan.rejected.length ||
    baseline?.rejected.length ||
    plan.retentionDays !== 90 ||
    (baseline &&
      baseline.conversations.some((old) => !plan.conversations.some((row) => id(row) === id(old))))
  )
    throw new ImportConflict();
  const counts = { inserted: 0, checkpointed: 0, reconciled: 0 };
  for (const row of plan.conversations) {
    const outcome = await db.transaction(async (tx) => {
      const checkpointId = id(row),
        sourceHash = hash(row);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${checkpointId}, 0))`);
      const [prior] = await tx
        .select()
        .from(s.migrationImports)
        .where(eq(s.migrationImports.id, checkpointId));
      if (prior && prior.targetTable !== "hat_conversations") throw new ImportConflict();
      if (prior?.sourceHash === sourceHash) return "checkpointed" as const;
      const [existing] = await tx.select().from(s.hatConversations).where(where(row)).for("update");
      if (prior) {
        const old = baseline?.conversations.find((value) => id(value) === checkpointId);
        if (
          prior.targetTable !== "hat_conversations" ||
          !old ||
          prior.sourceHash !== hash(old) ||
          !safeTransition(old, row) ||
          !(await exact(tx, old))
        )
          throw new ImportConflict();
        await tx.delete(s.hatConversationTurns).where(turnsWhere(row));
        await tx.update(s.hatConversations).set(meta(row)).where(where(row));
      } else {
        if (existing) throw new ImportConflict();
        await tx.insert(s.hatConversations).values(meta(row));
      }
      if (row.turns.length)
        await tx.insert(s.hatConversationTurns).values(
          row.turns.map((turn) => ({
            deployment: row.deployment,
            conversationId: row.id,
            id: turn.id,
            sequence: turn.sequence,
            askedAt: turn.askedAt,
            finishedAt: turn.finishedAt ?? null,
            status: turn.status,
            payload: turn,
          })),
        );
      await tx
        .insert(s.migrationImports)
        .values({
          id: checkpointId,
          sourceHash,
          archiveChecksum: plan.archiveChecksum,
          targetTable: "hat_conversations",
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
    await report({ id: id(row), outcome });
  }
  return counts;
}

export async function verifyConversationPlan(db: Database, plan: ConversationPlan) {
  if (plan.rejected.length) throw new ImportConflict();
  const mismatches: string[] = [];
  await db.transaction(async (tx) => {
    await tx.execute(sql`set transaction isolation level repeatable read read only`);
    for (const row of plan.conversations) if (!(await exact(tx, row))) mismatches.push(id(row));
    const expected = new Set(plan.conversations.map((row) => `${row.deployment}:${row.id}`));
    const actual = await tx.select().from(s.hatConversations);
    for (const row of actual)
      if (!expected.has(`${row.deployment}:${row.id}`))
        mismatches.push(`unexpected:${row.deployment}:${row.id}`);
  });
  return {
    valid: mismatches.length === 0,
    conversations: plan.conversations.length,
    turns: plan.conversations.reduce((total, row) => total + row.turns.length, 0),
    mismatches,
  };
}
