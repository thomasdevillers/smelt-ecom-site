import { appendFile, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { databaseConfig } from "../../lib/db/config";
import * as schema from "../../lib/db/schema";
import { readReviewCustomSource } from "./review-custom-source";
import { planNotificationReceipts, type NotificationPlan } from "./notification-plan";
import { applyNotificationPlan, verifyNotificationPlan } from "./notification-write";
import { decryptArchive, encryptArchive, privateDirectory, sha256 } from "./baseline";
import { canonical } from "./review-custom-plan";

const privatePath = (value: string) => {
  const path = resolve(value);
  if (!path.startsWith(resolve(".local/migration") + "/"))
    throw new Error("Private path required.");
  return path;
};
let stage = "arguments";
async function main() {
  const [captureArg, ownershipArg, referencesArg, ...args] = process.argv.slice(2);
  if (
    !captureArg ||
    !ownershipArg ||
    !referencesArg ||
    args.some(
      (arg) =>
        !["--apply", "--verify"].includes(arg) &&
        !/^--plan=[a-f0-9]{64}$/.test(arg) &&
        !arg.startsWith("--reconcile-from="),
    ) ||
    (args.includes("--apply") && args.includes("--verify"))
  )
    throw new Error("Invalid options.");
  const key = await readFile(".local/migration/backup.key");
  stage = "source-capture";
  const source = await readReviewCustomSource(
    privatePath(captureArg),
    key,
    /^smelt:(order-confirmation|owner-order):/,
  );
  const ownership = JSON.parse(await readFile(privatePath(ownershipArg), "utf8"));
  stage = "ownership";
  if (
    !ownership ||
    typeof ownership !== "object" ||
    Array.isArray(ownership) ||
    Object.entries(ownership).some(
      ([source, mode]) =>
        !/^smelt:(order-confirmation|owner-order):/.test(source) ||
        !["live", "test"].includes(String(mode)),
    )
  )
    throw new Error("Explicit ownership map required.");
  const referenceDirectory = privatePath(referencesArg),
    referenceFile = resolve(referenceDirectory, "references.jsonl.gz.aes");
  stage = "reference-registry";
  const referenceSummary = JSON.parse(
    await readFile(resolve(referenceDirectory, "summary.json"), "utf8"),
  );
  if (referenceSummary.archiveSha256 !== sha256(await readFile(referenceFile)))
    throw new Error("Reference archive checksum mismatch.");
  const referenceRows: unknown[] = [];
  for await (const row of decryptArchive(referenceFile, key)) referenceRows.push(row);
  const registry = referenceRows[0] as {
    version: number;
    records: { environment: "live" | "test"; reference: string }[];
  };
  if (
    referenceRows.length !== 1 ||
    registry.version !== 1 ||
    !Array.isArray(registry.records) ||
    registry.records.length !== referenceSummary.references ||
    registry.records.some(
      (row) => !["live", "test"].includes(row.environment) || typeof row.reference !== "string",
    )
  )
    throw new Error("Invalid reference registry.");
  const references = {
    live: registry.records.filter((row) => row.environment === "live").map((row) => row.reference),
    test: registry.records.filter((row) => row.environment === "test").map((row) => row.reference),
  };
  const prior = args.filter((arg) => arg.startsWith("--reconcile-from="));
  if (prior.length > 1) throw new Error("One baseline only.");
  let baseline: NotificationPlan | undefined;
  if (prior.length) {
    const records = [];
    for await (const row of decryptArchive(
      resolve(privatePath(prior[0].slice("--reconcile-from=".length)), "plan.jsonl.gz.aes"),
      key,
    ))
      records.push(row);
    if (records.length !== 1) throw new Error("Invalid baseline.");
    baseline = records[0] as NotificationPlan;
    if (baseline.digest !== sha256(canonical({ ...baseline, digest: undefined })))
      throw new Error("Invalid baseline checksum.");
  }
  stage = "offline-plan";
  const plan = planNotificationReceipts(
    source.snapshots,
    source.archiveChecksum,
    ownership,
    references,
    baseline,
  );
  stage = "private-report";
  const output = resolve(privatePath(captureArg), `notifications-${Date.now()}`);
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
    receipts: plan.records.length,
    accepted: plan.records.filter((row) => row.state === "accepted").length,
    held: plan.records.filter((row) => row.state === "manual_review").length,
    linkedToOrders: plan.records.filter((row) => row.orderReference !== null).length,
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
    console.log("Offline plan only; no SQL/provider connections or messages.");
    return;
  }
  if (
    plan.rejected.length ||
    !args.includes(`--plan=${plan.digest}`) ||
    (baseline && args.includes("--apply") && process.env.ORDER_NOTIFICATIONS_PAUSED !== "true")
  )
    throw new Error("Reviewed clean plan and explicit paused reconciliation required.");
  if (
    args.includes("--apply") &&
    process.env.ORDER_NOTIFICATION_STORE === "postgres" &&
    (!baseline || process.env.ORDER_NOTIFICATIONS_PAUSED !== "true")
  )
    throw new Error("SQL authority requires a paused exact-baseline reconciliation.");
  stage = "sql";
  const pool = new Pool({
    connectionString: databaseConfig(process.env, "migration").connectionString,
    max: 3,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
  });
  try {
    const db = drizzle(pool, { schema });
    const result = args.includes("--verify")
      ? await verifyNotificationPlan(db, plan)
      : await applyNotificationPlan(db, plan, baseline, async (row) => {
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
    `Order notification import stopped at ${stage}; inspect private reports. Imports never send messages or retry provider actions.`,
  );
  process.exitCode = 1;
});
