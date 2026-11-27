import { and, asc, desc, eq, gt, lte, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { HatAnswer } from "../askHatShared";
import type { HatConversationSummary, HatTurn } from "../hatConversations";
import { conversationExpiry } from "../conversationPersistence";
import * as s from "./schema";

type Database = PgDatabase<PgQueryResultHKT, typeof s>;
const summary = (row: typeof s.hatConversations.$inferSelect): HatConversationSummary => ({
  id: row.id,
  firstQuestion: row.firstQuestion,
  startedAt: new Date(row.startedAt).toISOString(),
  updatedAt: new Date(row.updatedAt).toISOString(),
  turnCount: row.turnCount,
});

export function conversationDomain(db: Database, deployment: string, clock = () => new Date()) {
  const identity = (id: string) =>
    and(eq(s.hatConversations.deployment, deployment), eq(s.hatConversations.id, id));
  const turnIdentity = (conversationId: string, id: string) =>
    and(
      eq(s.hatConversationTurns.deployment, deployment),
      eq(s.hatConversationTurns.conversationId, conversationId),
      eq(s.hatConversationTurns.id, id),
    );
  async function lock(tx: Database, id: string) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`hat-conversation:${deployment}:${id}`}, 0))`,
    );
  }
  return {
    async begin(id: string, proposed: HatTurn): Promise<HatTurn> {
      return db.transaction(async (tx) => {
        await lock(tx, id);
        const now = clock().toISOString();
        // Expired history is never resurrected by a reused browser conversation ID.
        await tx
          .delete(s.hatConversations)
          .where(and(identity(id), lte(s.hatConversations.expiresAt, now)));
        await tx
          .insert(s.hatConversations)
          .values({
            deployment,
            id,
            firstQuestion: proposed.question,
            startedAt: proposed.askedAt,
            updatedAt: proposed.askedAt,
            turnCount: 0,
            expiresAt: conversationExpiry(proposed.askedAt),
          })
          .onConflictDoNothing();
        const [row] = await tx.select().from(s.hatConversations).where(identity(id)).for("update");
        const [prior] = await tx
          .select()
          .from(s.hatConversationTurns)
          .where(turnIdentity(id, proposed.id));
        if (prior) {
          if (
            prior.payload.question !== proposed.question ||
            prior.payload.askedAt !== proposed.askedAt
          )
            throw new Error("hat_transcript_identity_conflict");
          return prior.payload;
        }
        const turn = { ...proposed, sequence: row.turnCount + 1 };
        const updatedAt = new Date(
          Math.max(Date.parse(row.updatedAt), Date.parse(turn.askedAt)),
        ).toISOString();
        await tx.insert(s.hatConversationTurns).values({
          deployment,
          conversationId: id,
          id: turn.id,
          sequence: turn.sequence,
          askedAt: turn.askedAt,
          status: "pending",
          payload: turn,
        });
        await tx
          .update(s.hatConversations)
          .set({
            turnCount: turn.sequence,
            updatedAt,
            expiresAt: conversationExpiry(updatedAt),
          })
          .where(identity(id));
        return turn;
      });
    },
    async finish(id: string, turn: HatTurn, outcome: { answer: HatAnswer } | { error: string }) {
      await db.transaction(async (tx) => {
        await lock(tx, id);
        const now = clock().toISOString();
        const [row] = await tx
          .select()
          .from(s.hatConversations)
          .where(and(identity(id), gt(s.hatConversations.expiresAt, now)))
          .for("update");
        const [stored] = await tx
          .select()
          .from(s.hatConversationTurns)
          .where(turnIdentity(id, turn.id))
          .for("update");
        if (!row || !stored) throw new Error("hat_transcript_missing");
        if (
          stored.sequence !== turn.sequence ||
          stored.payload.question !== turn.question ||
          stored.payload.askedAt !== turn.askedAt
        )
          throw new Error("hat_transcript_identity_conflict");
        // A repeated completion cannot overwrite an answer or extend retention.
        if (stored.status !== "pending") return;
        const finishedAt = new Date(
          Math.max(Date.parse(now), Date.parse(turn.askedAt)),
        ).toISOString();
        const payload: HatTurn = {
          ...stored.payload,
          ...outcome,
          finishedAt,
          status: "answer" in outcome ? "answered" : "error",
        };
        await tx
          .update(s.hatConversationTurns)
          .set({ payload, status: payload.status, finishedAt })
          .where(turnIdentity(id, turn.id));
        const updatedAt = new Date(
          Math.max(Date.parse(row.updatedAt), Date.parse(finishedAt)),
        ).toISOString();
        await tx
          .update(s.hatConversations)
          .set({ updatedAt, expiresAt: conversationExpiry(updatedAt) })
          .where(identity(id));
      });
    },
    async page(page: number) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`set transaction isolation level repeatable read read only`);
        const where = and(
          eq(s.hatConversations.deployment, deployment),
          gt(s.hatConversations.expiresAt, clock().toISOString()),
        );
        const [totals] = await tx
          .select({ total: sql<number>`count(*)::integer` })
          .from(s.hatConversations)
          .where(where);
        const pageCount = Math.ceil(totals.total / 20);
        const currentPage = Math.max(1, Math.min(page, Math.max(1, pageCount)));
        const rows = await tx
          .select()
          .from(s.hatConversations)
          .where(where)
          .orderBy(desc(s.hatConversations.startedAt), desc(s.hatConversations.id))
          .limit(20)
          .offset((currentPage - 1) * 20);
        return {
          conversations: rows.map(summary),
          total: totals.total,
          page: currentPage,
          pageCount,
        };
      });
    },
    async find(id: string) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`set transaction isolation level repeatable read read only`);
        const [row] = await tx
          .select()
          .from(s.hatConversations)
          .where(and(identity(id), gt(s.hatConversations.expiresAt, clock().toISOString())));
        if (!row) return null;
        const turns = await tx
          .select()
          .from(s.hatConversationTurns)
          .where(
            and(
              eq(s.hatConversationTurns.deployment, deployment),
              eq(s.hatConversationTurns.conversationId, id),
            ),
          )
          .orderBy(asc(s.hatConversationTurns.sequence));
        return { ...summary(row), turns: turns.map((turn) => turn.payload) };
      });
    },
    async cleanup() {
      const rows = await db
        .delete(s.hatConversations)
        .where(
          and(
            eq(s.hatConversations.deployment, deployment),
            lte(s.hatConversations.expiresAt, clock().toISOString()),
          ),
        )
        .returning({ id: s.hatConversations.id });
      return { expiredConversations: rows.length };
    },
  };
}
