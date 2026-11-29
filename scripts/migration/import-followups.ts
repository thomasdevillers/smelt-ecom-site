import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { databaseConfig } from "../../lib/db/config";
import * as schema from "../../lib/db/schema";
import { readReviewCustomSource } from "./review-custom-source";
import { planFollowups, type FollowupPlan } from "./followup-plan";
import { applyFollowupPlan, verifyFollowupPlan } from "./followup-write";
import { decryptArchive, encryptArchive, privateDirectory, sha256 } from "./baseline";
import { canonical } from "./review-custom-plan";
const privatePath = (arg: string) => {
  const path = resolve(arg);
  if (!path.startsWith(resolve(".local/migration") + "/"))
    throw new Error("Private path required.");
  return path;
};
async function main() {
  const [captureArg, ...args] = process.argv.slice(2);
  if (
    !captureArg ||
    args.some(
      (arg) =>
        !["--apply", "--verify"].includes(arg) &&
        !/^--plan=[a-f0-9]{64}$/.test(arg) &&
        !arg.startsWith("--ownership=") &&
        !arg.startsWith("--reconcile-from="),
    ) ||
    (args.includes("--apply") && args.includes("--verify"))
  )
    throw new Error("Invalid options.");
  const key = await readFile(".local/migration/backup.key");
  const ownerArgs = args.filter((arg) => arg.startsWith("--ownership="));
  if (ownerArgs.length !== 1) throw new Error("Explicit encrypted ownership map required.");
  let ownership: Record<string, "live" | "test"> | undefined;
  let ownerRows = 0;
  for await (const row of decryptArchive(
    privatePath(ownerArgs[0].slice("--ownership=".length)),
    key,
  )) {
    ownership = (row as { ownership: Record<string, "live" | "test"> }).ownership;
    ownerRows++;
  }
  if (ownerRows !== 1 || !ownership || typeof ownership !== "object")
    throw new Error("Invalid ownership evidence.");
  const source = await readReviewCustomSource(privatePath(captureArg), key, /^smelt:followup:/);
  const priors = args.filter((arg) => arg.startsWith("--reconcile-from="));
  if (priors.length > 1) throw new Error("One baseline only.");
  let baseline: FollowupPlan | undefined;
  if (priors.length) {
    const rows = [];
    for await (const row of decryptArchive(
      resolve(privatePath(priors[0].slice("--reconcile-from=".length)), "plan.jsonl.gz.aes"),
      key,
    ))
      rows.push(row);
    baseline = rows[0] as FollowupPlan;
    if (
      rows.length !== 1 ||
      baseline.digest !== sha256(canonical({ ...baseline, digest: undefined }))
    )
      throw new Error("Invalid baseline.");
  }
  const plan = planFollowups(source.snapshots, source.archiveChecksum, ownership, baseline),
    output = resolve(privatePath(captureArg), `followups-${Date.now()}`);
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
    namespaces: plan.records.length,
    leads: plan.records.reduce((n, row) => n + row.leads.length, 0),
    due: plan.records.reduce((n, row) => n + row.due.length, 0),
    accepted: plan.records.reduce(
      (n, row) => n + row.notices.filter((v) => v.state === "accepted").length,
      0,
    ),
    held: plan.records.reduce(
      (n, row) => n + row.notices.filter((v) => v.state === "manual_review").length,
      0,
    ),
    quarantined: plan.rejected.length,
    ignoredOperationalKeys: plan.ignoredOperationalKeys,
    reportDirectory: output,
  };
  await writeFile(resolve(output, "summary.json"), JSON.stringify(summary, null, 2), {
    flag: "wx",
    mode: 0o600,
  });
  console.log(JSON.stringify(summary, null, 2));
  if (!args.includes("--apply") && !args.includes("--verify")) return;
  if (
    plan.rejected.length ||
    !args.includes(`--plan=${plan.digest}`) ||
    (args.includes("--apply") && baseline && process.env.FOLLOWUPS_PAUSED !== "true") ||
    (args.includes("--apply") &&
      process.env.FOLLOWUP_STORE === "postgres" &&
      (!baseline || process.env.FOLLOWUPS_PAUSED !== "true"))
  )
    throw new Error("Reviewed clean plan and paused exact-baseline reconciliation required.");
  const pool = new Pool({
    connectionString: databaseConfig(process.env, "migration").connectionString,
    max: 1,
    connectionTimeoutMillis: 10000,
    statement_timeout: 15000,
  });
  try {
    const db = drizzle(pool, { schema }),
      result = args.includes("--verify")
        ? await verifyFollowupPlan(db, plan)
        : await applyFollowupPlan(db, plan, baseline);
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
    "Followup import stopped; inspect private reports. No providers or messages invoked.",
  );
  process.exitCode = 1;
});
