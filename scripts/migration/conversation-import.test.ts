import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as s from "../../lib/db/schema";
import { classify, type Snapshot } from "./baseline";
import { planConversations, type ConversationPlan } from "./conversation-plan";
import { applyConversationPlan, verifyConversationPlan } from "./conversation-write";
import { conversationDomain } from "../../lib/db/conversation-domain";

const at = "2026-11-01T12:00:00.000Z",
  id = randomUUID(),
  turnId = randomUUID();
const prefix = "smelt:ask-hat:conversations:v1:production";
const snapshot = (key: string, type: string, logical: unknown): Snapshot => ({
  kind: "redis",
  key,
  type,
  logical,
  pttl: -1,
  expiresAt: null,
  observedAt: at,
  cardinality: 1,
  dump: "",
  checksum: "",
  classification: classify(key),
  unstable: false,
});
function records() {
  return [
    snapshot(`${prefix}:index`, "zset", [[id, String(Date.parse(at))]]),
    snapshot(`${prefix}:${id}:meta`, "hash", [
      ["id", id],
      ["firstQuestion", "Synthetic?"],
      ["startedAt", at],
      ["updatedAt", at],
      ["turnCount", "1"],
    ]),
    snapshot(`${prefix}:${id}:turns`, "hash", [
      [
        turnId,
        JSON.stringify({
          id: turnId,
          sequence: 1,
          question: "Synthetic?",
          askedAt: at,
          status: "pending",
        }),
      ],
    ]),
  ];
}
const plan = () => planConversations(records(), "archive");
describe("offline conversation planning", () => {
  it("preserves deployment, IDs, pending turns and 90 days from original activity", () => {
    const result = plan();
    expect(result.rejected).toEqual([]);
    expect(result.conversations[0]).toMatchObject({
      deployment: "production",
      id,
      turnCount: 1,
      updatedAt: at,
      expiresAt: "2027-01-30T12:00:00.000Z",
      turns: [{ id: turnId, status: "pending" }],
    });
    expect(plan().digest).toBe(result.digest);
  });
  it("quarantines unknown metadata, orphan records and inconsistent sequences", () => {
    const unknown = records();
    (unknown[1].logical as unknown[]).push(["unknown", "retain for review"]);
    expect(planConversations(unknown, "archive").rejected[0].reason).toBe("unknown-metadata-field");
    expect(planConversations(records().slice(1), "archive").rejected[0].reason).toBe(
      "incomplete-conversation",
    );
    const mismatch = records();
    (mismatch[1].logical as string[][]).find((pair) => pair[0] === "turnCount")![1] = "2";
    expect(planConversations(mismatch, "archive").rejected[0].reason).toBe(
      "turn-sequence-or-first-question-mismatch",
    );
  });
  it("rejects source instability, duplicate keys and unexpected expiry instead of guessing", () => {
    const source = records();
    expect(planConversations([...source, source[0]], "archive").rejected).not.toHaveLength(0);
    source[0].unstable = true;
    expect(planConversations(source, "archive").rejected).not.toHaveLength(0);
    source[0].unstable = false;
    source[0].expiresAt = at;
    expect(planConversations(source, "archive").rejected).not.toHaveLength(0);
  });
  it("retains expired historical timestamps rather than renewing them at import", () => {
    expect(plan().conversations[0].expiresAt).toBe("2027-01-30T12:00:00.000Z");
    const older = records().map((row) => ({
      ...row,
      logical: JSON.parse(
        JSON.stringify(row.logical)
          .replaceAll("2026-11-01", "2020-11-01")
          .replaceAll(String(Date.parse(at)), String(Date.parse("2020-11-01T12:00:00Z"))),
      ),
    }));
    expect(planConversations(older, "archive").conversations[0].expiresAt).toBe(
      "2021-01-30T12:00:00.000Z",
    );
  });
});
const client = new PGlite({ extensions: { pg_trgm } }),
  db = drizzle(client, { schema: s });
beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
}, 30_000);
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  await client.exec("truncate hat_conversations, migration_imports cascade");
});
describe("checkpointed conversation import", () => {
  it("imports and reruns atomically, without creating payment namespaces", async () => {
    expect(await applyConversationPlan(db, plan())).toEqual({
      inserted: 1,
      checkpointed: 0,
      reconciled: 0,
    });
    expect(await applyConversationPlan(db, plan())).toEqual({
      inserted: 0,
      checkpointed: 1,
      reconciled: 0,
    });
    expect(await verifyConversationPlan(db, plan())).toMatchObject({
      valid: true,
      conversations: 1,
      turns: 1,
    });
    expect(await db.select().from(s.environments)).toHaveLength(0);
  });
  it("does not recreate history deleted by retention cleanup on a rerun", async () => {
    await applyConversationPlan(db, plan());
    await db.delete(s.hatConversations);
    expect((await applyConversationPlan(db, plan())).checkpointed).toBe(1);
    expect(await db.select().from(s.hatConversations)).toHaveLength(0);
    expect((await verifyConversationPlan(db, plan())).valid).toBe(false);
  });
  it("does not overwrite unrelated existing rows or apply a changed source without a baseline", async () => {
    const before = plan();
    await applyConversationPlan(db, before);
    const after = changed(before);
    await expect(applyConversationPlan(db, after)).rejects.toThrow();
    expect((await verifyConversationPlan(db, before)).valid).toBe(true);
  });
  it("reconciles a pending turn completion only against exact old records and checkpoint", async () => {
    const before = plan(),
      after = changed(before);
    await applyConversationPlan(db, before);
    expect((await applyConversationPlan(db, after, before)).reconciled).toBe(1);
    expect((await verifyConversationPlan(db, after)).valid).toBe(true);
    expect((await applyConversationPlan(db, after, before)).checkpointed).toBe(1);
  });
  it("stops changed-source reconciliation after a newer application write", async () => {
    const before = plan();
    await applyConversationPlan(db, before);
    await conversationDomain(db, "production", () => new Date(at)).begin(id, {
      id: randomUUID(),
      sequence: 0,
      question: "New application write?",
      askedAt: at,
      status: "pending",
    });
    await expect(applyConversationPlan(db, changed(before), before)).rejects.toThrow();
    expect((await db.select().from(s.hatConversations))[0].turnCount).toBe(2);
  });
  it("rejects removals and terminal-turn rewrites", async () => {
    const before = plan(),
      after = changed(before);
    await applyConversationPlan(db, after);
    await expect(
      applyConversationPlan(db, { ...after, conversations: [] }, after),
    ).rejects.toThrow();
    const rewritten = structuredClone(after);
    rewritten.conversations[0].turns[0].answer!.answer = "Changed terminal answer";
    await expect(applyConversationPlan(db, rewritten, after)).rejects.toThrow();
    expect((await verifyConversationPlan(db, after)).valid).toBe(true);
  });
  it("detects unexpected target rows and source disagreement", async () => {
    await applyConversationPlan(db, plan());
    expect((await verifyConversationPlan(db, planConversations([], "empty-source"))).valid).toBe(
      false,
    );
    await db
      .update(s.hatConversations)
      .set({ firstQuestion: "Destination drift" })
      .where(eq(s.hatConversations.id, id));
    expect((await verifyConversationPlan(db, plan())).valid).toBe(false);
  });
});
function changed(before: ConversationPlan): ConversationPlan {
  const after = structuredClone(before);
  after.conversations[0].turns[0] = {
    ...after.conversations[0].turns[0],
    status: "answered",
    finishedAt: at,
    answer: { answer: "Synthetic answer", sources: ["fit"], needsHuman: false },
  };
  return after;
}
