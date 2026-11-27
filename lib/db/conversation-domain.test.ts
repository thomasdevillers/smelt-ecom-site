import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import * as s from "./schema";
import { conversationDomain } from "./conversation-domain";
import {
  conversationExpiry,
  conversationStore,
  assertConversationsWritable,
} from "../conversationPersistence";
import {
  beginHatTurn,
  finishHatTurn,
  listHatConversations,
  getHatConversation,
} from "../hatConversations.server";
import type { HatTurn } from "../hatConversations";

const mocks = vi.hoisted(() => ({ redis: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("./client", () => ({ postgresStore: () => ({ db }) }));
vi.mock("../admin/store", async (original) => ({
  ...(await original<typeof import("../admin/store")>()),
  adminStore: () => {
    mocks.redis();
    throw new Error("Redis transcript access forbidden.");
  },
}));
const client = new PGlite({ extensions: { pg_trgm } }),
  db = drizzle(client, { schema: s });
const at = "2026-11-27T12:00:00.000Z";
const answer = { answer: "Synthetic answer.", sources: ["fit" as const], needsHuman: false };
let now = at;
const domain = () => conversationDomain(db, "production", () => new Date(now));
const pending = (question = "Synthetic question?"): HatTurn => ({
  id: randomUUID(),
  sequence: 0,
  question,
  askedAt: now,
  status: "pending",
});
beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
}, 30_000);
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  await client.exec("truncate hat_conversations cascade");
  now = at;
  vi.clearAllMocks();
  vi.stubEnv("CONVERSATION_STORE", "postgres");
  vi.stubEnv("CONVERSATIONS_PAUSED", "false");
  vi.stubEnv("VERCEL_ENV", "production");
});
afterEach(() => vi.unstubAllEnvs());

describe("SQL saved conversations", () => {
  it("keeps concurrent questions, sequence, first question and the original index date", async () => {
    const id = randomUUID();
    const turns = await Promise.all(
      Array.from({ length: 8 }, (_, i) => domain().begin(id, pending(`Question ${i}?`))),
    );
    expect(turns.map((turn) => turn.sequence).sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect((await domain().find(id))?.turns).toHaveLength(8);
    expect((await domain().page(1)).conversations[0]).toMatchObject({
      startedAt: at,
      turnCount: 8,
    });
  });
  it("preserves completed/error/pending turns and never accepts client assistant history", async () => {
    const id = randomUUID();
    const first = await domain().begin(id, pending());
    now = "2026-11-27T12:01:00.000Z";
    await domain().finish(id, first, { answer });
    const second = await domain().begin(id, pending("Another?"));
    await domain().finish(id, second, { error: "Synthetic error" });
    await domain().begin(id, pending("Pending?"));
    expect((await domain().find(id))?.turns.map((turn) => turn.status)).toEqual([
      "answered",
      "error",
      "pending",
    ]);
    expect(new Date((await db.select().from(s.hatConversations))[0].expiresAt).toISOString()).toBe(
      conversationExpiry(now),
    );
  });
  it("does not overwrite completed answers or extend retention on a repeated finish", async () => {
    const id = randomUUID(),
      turn = await domain().begin(id, pending());
    await domain().finish(id, turn, { answer });
    now = "2026-12-01T12:00:00.000Z";
    await domain().finish(id, turn, { error: "Do not overwrite" });
    const row = (await domain().find(id))!;
    expect(row.updatedAt).toBe(at);
    expect(row.turns[0]).toMatchObject({ status: "answered", answer });
  });
  it("rejects changed turn identity", async () => {
    const id = randomUUID(),
      turn = await domain().begin(id, pending());
    await expect(domain().finish(id, { ...turn, question: "Changed" }, { answer })).rejects.toThrow(
      "identity",
    );
    expect((await domain().find(id))?.turns[0].status).toBe("pending");
  });
  it("resumes an identical begin without increasing the sequence", async () => {
    const id = randomUUID(),
      proposed = pending();
    expect(await domain().begin(id, proposed)).toEqual(await domain().begin(id, proposed));
    expect((await domain().find(id))?.turnCount).toBe(1);
  });
  it("hides expired records before cleanup and cascades expired turns", async () => {
    const id = randomUUID();
    await domain().begin(id, pending());
    now = conversationExpiry(at);
    expect(await domain().find(id)).toBeNull();
    expect((await domain().page(1)).total).toBe(0);
    expect(await domain().cleanup()).toEqual({ expiredConversations: 1 });
    expect(await db.select().from(s.hatConversationTurns)).toHaveLength(0);
  });
  it("reused expired IDs start fresh and late completions cannot resurrect old turns", async () => {
    const id = randomUUID(),
      old = await domain().begin(id, pending());
    now = conversationExpiry(at);
    const fresh = await domain().begin(id, pending("Fresh?"));
    expect(fresh.sequence).toBe(1);
    expect((await domain().find(id))?.firstQuestion).toBe("Fresh?");
    await expect(domain().finish(id, old, { answer })).rejects.toThrow("missing");
    expect((await domain().find(id))?.turns).toHaveLength(1);
  });
  it("isolates deployment ownership without inventing a payment-mode relationship", async () => {
    const id = randomUUID();
    await domain().begin(id, pending());
    expect(await conversationDomain(db, "local", () => new Date(now)).find(id)).toBeNull();
    expect(await db.select().from(s.environments)).toHaveLength(0);
  });
  it("pages in stable original-start order and clamps the end of the list", async () => {
    for (let i = 0; i < 23; i++) await domain().begin(randomUUID(), pending());
    const first = await domain().page(1),
      last = await domain().page(99);
    expect(first).toMatchObject({ total: 23, page: 1, pageCount: 2 });
    expect(first.conversations).toHaveLength(20);
    expect(last.conversations).toHaveLength(3);
    expect(new Set([...first.conversations, ...last.conversations].map((row) => row.id)).size).toBe(
      23,
    );
  });
  it("extends retention only when new activity is actually persisted", async () => {
    const id = randomUUID();
    await domain().begin(id, pending());
    now = "2027-01-01T12:00:00.000Z";
    await domain().begin(id, pending("Follow-up?"));
    expect(new Date((await db.select().from(s.hatConversations))[0].expiresAt).toISOString()).toBe(
      conversationExpiry(now),
    );
    expect((await domain().find(id))?.startedAt).toBe(at);
  });
  it("enforces retention and payload/projection constraints in SQL", async () => {
    const id = randomUUID(),
      turn = await domain().begin(id, pending());
    await expect(
      db.update(s.hatConversations).set({ expiresAt: "2030-01-01T00:00:00Z" }),
    ).rejects.toThrow();
    await expect(
      db
        .update(s.hatConversationTurns)
        .set({ payload: {} as HatTurn })
        .where(eq(s.hatConversationTurns.id, turn.id)),
    ).rejects.toThrow();
  });
  it("routes the existing entry points to SQL without using Redis", async () => {
    const id = randomUUID(),
      turn = await beginHatTurn(id, "Fit?");
    await finishHatTurn(id, turn, { answer });
    expect((await getHatConversation(id))?.turns[0].status).toBe("answered");
    expect((await listHatConversations(1)).total).toBe(1);
    expect(mocks.redis).not.toHaveBeenCalled();
  });
  it("rejects previews, invalid selectors and invalid/active pauses without fallback", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    expect(() => conversationStore()).toThrow("previews");
    await expect(listHatConversations(1)).rejects.toThrow();
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("CONVERSATIONS_PAUSED", "true");
    expect(assertConversationsWritable).toThrow("paused");
    await expect(beginHatTurn(randomUUID(), "Fit?")).rejects.toThrow("paused");
    vi.stubEnv("CONVERSATIONS_PAUSED", "typo");
    expect(assertConversationsWritable).toThrow("invalid");
    vi.stubEnv("CONVERSATION_STORE", "typo");
    expect(() => conversationStore()).toThrow("invalid");
    expect(mocks.redis).not.toHaveBeenCalled();
  });
});
