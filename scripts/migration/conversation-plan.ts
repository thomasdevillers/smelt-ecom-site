/** Offline-only transcript planner. Deployment ownership and original activity
 * dates are preserved; the approved 90-day clock is never restarted on import. */
import { isHatConversationId, type HatTurn } from "../../lib/hatConversations";
import { conversationExpiry } from "../../lib/conversationPersistence";
import { sha256, type Snapshot } from "./baseline";
import { canonical } from "./review-custom-plan";

export interface ConversationImport {
  deployment: string;
  id: string;
  firstQuestion: string;
  startedAt: string;
  updatedAt: string;
  turnCount: number;
  expiresAt: string;
  turns: HatTurn[];
  sources: string[];
}
export interface ConversationPlan {
  version: 1;
  retentionDays: 90;
  archiveChecksum: string;
  conversations: ConversationImport[];
  sourceKeys: number;
  rejected: { source: string; reason: string }[];
  digest: string;
}
const decode = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};
const timestamp = (value: unknown) => {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)))
    throw new Error("invalid-timestamp");
  return new Date(value).toISOString();
};
function pairs(row: Snapshot): [string, unknown][] {
  if (!Array.isArray(row.logical) || !["hash", "zset"].includes(row.type))
    throw new Error("invalid-collection");
  const seen = new Set<string>();
  return row.logical.map((pair) => {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      typeof pair[0] !== "string" ||
      seen.has(pair[0])
    )
      throw new Error("invalid-collection-entry");
    seen.add(pair[0]);
    return [pair[0], decode(pair[1])];
  });
}

export function planConversations(
  snapshots: Snapshot[],
  archiveChecksum: string,
): ConversationPlan {
  const plan: ConversationPlan = {
    version: 1,
    retentionDays: 90,
    archiveChecksum,
    conversations: [],
    sourceKeys: snapshots.length,
    rejected: [],
    digest: "",
  };
  const groups = new Map<
    string,
    {
      deployment: string;
      id: string;
      meta?: Snapshot;
      turns?: Snapshot;
      index?: { source: string; score: number };
    }
  >();
  const seen = new Set<string>();
  const group = (deployment: string, id: string) => {
    if (!isHatConversationId(id)) throw new Error("invalid-conversation-id");
    const key = `${deployment}:${id}`;
    const value = groups.get(key) ?? { deployment, id };
    groups.set(key, value);
    return value;
  };
  for (const row of snapshots) {
    try {
      if (seen.has(row.key) || row.unstable || row.expiresAt !== null)
        throw new Error("duplicate-unstable-or-expiring-conversation-source");
      seen.add(row.key);
      const match = /^smelt:ask-hat:conversations:v1:([a-zA-Z0-9_-]{1,80}):(.+)$/.exec(row.key);
      if (!match) throw new Error("unknown-conversation-source");
      if (match[2] === "index") {
        if (row.type !== "zset") throw new Error("invalid-index-type");
        for (const [id, raw] of pairs(row)) {
          const score = Number(raw);
          if (!Number.isSafeInteger(score) || score <= 0) throw new Error("invalid-index-score");
          group(match[1], id).index = { source: row.key, score };
        }
      } else {
        const detail = /^([^:]+):(meta|turns)$/.exec(match[2]);
        if (!detail || row.type !== "hash") throw new Error("unknown-conversation-source");
        group(match[1], detail[1])[detail[2] as "meta" | "turns"] = row;
      }
    } catch (error) {
      plan.rejected.push({
        source: row.key,
        reason: error instanceof Error ? error.message : "invalid-source",
      });
    }
  }
  for (const value of groups.values()) {
    const source = `${value.deployment}:${value.id}`;
    try {
      if (!value.meta || !value.turns || !value.index) throw new Error("incomplete-conversation");
      const meta = Object.fromEntries(pairs(value.meta));
      if (
        Object.keys(meta).some(
          (key) => !["id", "firstQuestion", "startedAt", "updatedAt", "turnCount"].includes(key),
        )
      )
        throw new Error("unknown-metadata-field");
      if (meta.id !== value.id || typeof meta.firstQuestion !== "string" || !meta.firstQuestion)
        throw new Error("metadata-identity-mismatch");
      const startedAt = timestamp(meta.startedAt),
        updatedAt = timestamp(meta.updatedAt);
      const turnCount = Number(meta.turnCount);
      if (
        !Number.isSafeInteger(turnCount) ||
        turnCount <= 0 ||
        Date.parse(updatedAt) < Date.parse(startedAt) ||
        value.index.score !== Date.parse(startedAt)
      )
        throw new Error("invalid-conversation-metadata");
      const turns = pairs(value.turns)
        .map(([id, raw]) => {
          if (!raw || typeof raw !== "object" || Array.isArray(raw))
            throw new Error("invalid-turn");
          const turn = raw as HatTurn;
          if (
            !isHatConversationId(id) ||
            turn.id !== id ||
            !Number.isSafeInteger(turn.sequence) ||
            turn.sequence <= 0 ||
            typeof turn.question !== "string" ||
            !turn.question ||
            !["pending", "answered", "error"].includes(turn.status)
          )
            throw new Error("invalid-turn-identity");
          const askedAt = timestamp(turn.askedAt);
          if (Date.parse(askedAt) > Date.parse(updatedAt))
            throw new Error("turn-newer-than-metadata");
          if (turn.status === "pending") {
            if (
              turn.finishedAt !== undefined ||
              turn.answer !== undefined ||
              turn.error !== undefined
            )
              throw new Error("invalid-pending-turn");
          } else {
            const finishedAt = timestamp(turn.finishedAt);
            if (
              Date.parse(finishedAt) < Date.parse(askedAt) ||
              Date.parse(finishedAt) > Date.parse(updatedAt)
            )
              throw new Error("invalid-finished-turn-date");
            if (
              turn.status === "answered" &&
              (!turn.answer ||
                typeof turn.answer.answer !== "string" ||
                !Array.isArray(turn.answer.sources) ||
                typeof turn.answer.needsHuman !== "boolean")
            )
              throw new Error("invalid-answer");
            if (turn.status === "error" && typeof turn.error !== "string")
              throw new Error("invalid-error");
          }
          return turn;
        })
        .sort((a, b) => a.sequence - b.sequence);
      if (
        turns.length !== turnCount ||
        turns.some((turn, i) => turn.sequence !== i + 1) ||
        turns[0].question !== meta.firstQuestion ||
        timestamp(turns[0].askedAt) !== startedAt
      )
        throw new Error("turn-sequence-or-first-question-mismatch");
      plan.conversations.push({
        deployment: value.deployment,
        id: value.id,
        firstQuestion: meta.firstQuestion,
        startedAt,
        updatedAt,
        turnCount,
        expiresAt: conversationExpiry(updatedAt),
        turns,
        sources: [value.meta.key, value.turns.key, value.index.source].sort(),
      });
    } catch (error) {
      plan.rejected.push({
        source,
        reason: error instanceof Error ? error.message : "invalid-conversation",
      });
    }
  }
  plan.conversations.sort((a, b) =>
    `${a.deployment}:${a.id}`.localeCompare(`${b.deployment}:${b.id}`),
  );
  plan.digest = sha256(canonical({ ...plan, digest: undefined }));
  return plan;
}
