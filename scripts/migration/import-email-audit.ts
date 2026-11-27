import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { databaseConfig } from "../../lib/db/config";
import * as schema from "../../lib/db/schema";
import { readReviewCustomSource } from "./review-custom-source";
import { planEmailAudit, type EmailAuditPlan } from "./email-audit-plan";
import { applyEmailAuditPlan, verifyEmailAuditPlan } from "./email-audit-write";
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
  const [captureArg, ...args] = process.argv.slice(2);
  if (
    !captureArg ||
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
  const capture = privatePath(captureArg);
  const source = await readReviewCustomSource(capture, key, /^smelt:email-audit:/);
  const priors = args.filter((arg) => arg.startsWith("--reconcile-from="));
  if (priors.length > 1) throw new Error("One baseline only.");
  let baseline: EmailAuditPlan | undefined;
  if (priors.length) {
    const records = [];
    for await (const row of decryptArchive(
      resolve(privatePath(priors[0].slice("--reconcile-from=".length)), "plan.jsonl.gz.aes"),
      key,
    ))
      records.push(row);
    if (records.length !== 1) throw new Error("Invalid baseline.");
    baseline = records[0] as EmailAuditPlan;
    if (baseline.digest !== sha256(canonical({ ...baseline, digest: undefined })))
      throw new Error("Invalid baseline digest.");
  }
  stage = "offline-plan";
  const plan = planEmailAudit(source.snapshots, source.archiveChecksum, baseline);
  const output = resolve(capture, `audit-${Date.now()}`);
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
    reports: plan.records.filter((row) => row.report).length,
    handled: plan.records.reduce((count, row) => count + Object.keys(row.handled).length, 0),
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
    (baseline && args.includes("--apply") && process.env.EMAIL_AUDIT_PAUSED !== "true")
  )
    throw new Error("Reviewed clean plan and paused reconciliation required.");
  if (
    args.includes("--apply") &&
    process.env.EMAIL_AUDIT_STORE === "postgres" &&
    (!baseline || process.env.EMAIL_AUDIT_PAUSED !== "true")
  )
    throw new Error("SQL authority requires paused exact-baseline reconciliation.");
  stage = "sql";
  const pool = new Pool({
    connectionString: databaseConfig(process.env, "migration").connectionString,
    max: 1,
    connectionTimeoutMillis: 10000,
    statement_timeout: 15000,
  });
  try {
    const db = drizzle(pool, { schema });
    const result = args.includes("--verify")
      ? await verifyEmailAuditPlan(db, plan)
      : await applyEmailAuditPlan(db, plan, baseline);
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
    `Email audit import stopped at ${stage}; inspect private reports. No messages are sent or retried.`,
  );
  process.exitCode = 1;
});
