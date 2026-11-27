import { appendFile, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { databaseConfig } from "../../lib/db/config";
import * as schema from "../../lib/db/schema";
import { readReviewCustomSource } from "./review-custom-source";
import { planConversations, type ConversationPlan } from "./conversation-plan";
import { applyConversationPlan, verifyConversationPlan } from "./conversation-write";
import { decryptArchive, encryptArchive, privateDirectory, sha256 } from "./baseline";
import { canonical } from "./review-custom-plan";

function privatePath(value: string) {
  const path = resolve(value);
  if (!path.startsWith(resolve(".local/migration") + "/"))
    throw new Error("Private path required.");
  return path;
}
async function main() {
  const [sourceArg, ...args] = process.argv.slice(2);
  if (
    !sourceArg ||
    args.some(
      (arg) =>
        !["--apply", "--verify"].includes(arg) &&
        !/^--plan=[a-f0-9]{64}$/.test(arg) &&
        !arg.startsWith("--reconcile-from="),
    ) ||
    (args.includes("--apply") && args.includes("--verify"))
  )
    throw new Error("Invalid arguments.");
  const key = await readFile(".local/migration/backup.key");
  const directory = privatePath(sourceArg);
  const source = await readReviewCustomSource(directory, key, /^smelt:ask-hat:conversations:/);
  const plan = planConversations(source.snapshots, source.archiveChecksum);
  const output = resolve(directory, `conversations-${Date.now()}`);
  await privateDirectory(output);
  await encryptArchive(
    resolve(output, "plan.jsonl.gz.aes"),
    key,
    (async function* () {
      yield plan;
    })(),
  );
  const summary = {
    plan: plan.digest,
    sourceKeys: plan.sourceKeys,
    retentionDays: plan.retentionDays,
    conversations: plan.conversations.length,
    turns: plan.conversations.reduce((total, row) => total + row.turns.length, 0),
    quarantined: plan.rejected.length,
    reportDirectory: output,
  };
  await writeFile(resolve(output, "summary.json"), JSON.stringify(summary, null, 2), {
    flag: "wx",
    mode: 0o600,
  });
  await encryptArchive(
    resolve(output, "rejections.jsonl.gz.aes"),
    key,
    (async function* () {
      yield plan.rejected;
    })(),
  );
  console.log(JSON.stringify(summary, null, 2));
  if (!args.includes("--apply") && !args.includes("--verify")) {
    console.log("Offline plan only; no SQL/provider connections or actions.");
    return;
  }
  if (plan.rejected.length || !args.includes(`--plan=${plan.digest}`))
    throw new Error("Reviewed clean plan required.");
  let baseline: ConversationPlan | undefined;
  const prior = args.filter((arg) => arg.startsWith("--reconcile-from="));
  if (
    prior.length > 1 ||
    (prior.length && (!args.includes("--apply") || process.env.CONVERSATIONS_PAUSED !== "true"))
  )
    throw new Error("Explicit paused reconciliation required.");
  if (prior.length) {
    const rows = [];
    for await (const row of decryptArchive(
      resolve(privatePath(prior[0].slice("--reconcile-from=".length)), "plan.jsonl.gz.aes"),
      key,
    ))
      rows.push(row);
    if (rows.length !== 1) throw new Error("Invalid baseline.");
    baseline = rows[0] as ConversationPlan;
    if (baseline.digest !== sha256(canonical({ ...baseline, digest: undefined })))
      throw new Error("Invalid baseline digest.");
  }
  if (
    args.includes("--apply") &&
    process.env.CONVERSATION_STORE === "postgres" &&
    (!baseline || process.env.CONVERSATIONS_PAUSED !== "true")
  )
    throw new Error("SQL authority requires a paused exact-baseline reconciliation.");
  const pool = new Pool({
    connectionString: databaseConfig(process.env, "migration").connectionString,
    max: 1,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
  });
  try {
    const db = drizzle(pool, { schema });
    const result = args.includes("--verify")
      ? await verifyConversationPlan(db, plan)
      : await applyConversationPlan(db, plan, baseline, async (row) => {
          await appendFile(resolve(output, "outcomes.private.jsonl"), JSON.stringify(row) + "\n", {
            mode: 0o600,
          });
        });
    await writeFile(resolve(output, "result.private.json"), JSON.stringify(result, null, 2), {
      flag: "wx",
      mode: 0o600,
    });
    console.log(
      JSON.stringify({
        ...result,
        ...("mismatches" in result ? { mismatches: result.mismatches.length } : {}),
      }),
    );
    if ("valid" in result && !result.valid) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
main().catch(() => {
  console.error(
    "Conversation import stopped; inspect private evidence. No AI, email, payment or file-provider actions performed.",
  );
  process.exitCode = 1;
});
