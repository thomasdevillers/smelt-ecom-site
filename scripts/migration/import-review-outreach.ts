import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { databaseConfig } from "../../lib/db/config";
import * as schema from "../../lib/db/schema";
import { readReviewCustomSource } from "./review-custom-source";
import { planReviewOutreach, type ReviewOutreachPlan } from "./review-outreach-plan";
import { applyReviewOutreachPlan, verifyReviewOutreachPlan } from "./review-outreach-write";
import { decryptArchive, encryptArchive, privateDirectory, sha256 } from "./baseline";
import { canonical } from "./review-custom-plan";
const privatePath = (arg: string) => {
  const path = resolve(arg);
  if (!path.startsWith(resolve(".local/migration") + "/")) throw Error("Private path required.");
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
        !arg.startsWith("--reconcile-from="),
    ) ||
    (args.includes("--apply") && args.includes("--verify"))
  )
    throw Error("Invalid arguments.");
  const key = await readFile(".local/migration/backup.key"),
    source = await readReviewCustomSource(
      privatePath(captureArg),
      key,
      /^smelt:(review-outreach|review-refund-campaign):/,
    );
  const priors = args.filter((arg) => arg.startsWith("--reconcile-from="));
  if (priors.length > 1) throw Error("One baseline only.");
  let baseline: ReviewOutreachPlan | undefined;
  if (priors.length) {
    const rows = [];
    for await (const row of decryptArchive(
      resolve(privatePath(priors[0].slice("--reconcile-from=".length)), "plan.jsonl.gz.aes"),
      key,
    ))
      rows.push(row);
    baseline = rows[0] as ReviewOutreachPlan;
    if (
      rows.length !== 1 ||
      baseline.digest !== sha256(canonical({ ...baseline, digest: undefined }))
    )
      throw Error("Invalid baseline.");
  }
  const plan = planReviewOutreach(source.snapshots, source.archiveChecksum, baseline),
    output = resolve(privatePath(captureArg), `review-outreach-${Date.now()}`);
  await privateDirectory(output);
  await encryptArchive(
    `${output}/plan.jsonl.gz.aes`,
    key,
    (async function* () {
      yield plan;
    })(),
  );
  const receipts = plan.records.flatMap((row) => row.receipts);
  const summary = {
    plan: plan.digest,
    namespaces: plan.records.length,
    receipts: receipts.length,
    accepted: receipts.filter((row) => row.state === "accepted").length,
    held: receipts.filter((row) => row.state === "manual_review").length,
    history: plan.records.reduce((n, row) => n + row.history.length, 0),
    quarantined: plan.rejected.length,
    ignoredOperationalKeys: plan.ignoredOperationalKeys,
    reportDirectory: output,
  };
  await writeFile(`${output}/summary.json`, JSON.stringify(summary, null, 2), {
    flag: "wx",
    mode: 0o600,
  });
  console.log(JSON.stringify(summary, null, 2));
  if (!args.includes("--apply") && !args.includes("--verify")) return;
  if (
    plan.rejected.length ||
    !args.includes(`--plan=${plan.digest}`) ||
    (args.includes("--apply") && baseline && process.env.REVIEW_OUTREACH_PAUSED !== "true") ||
    (args.includes("--apply") &&
      process.env.REVIEW_OUTREACH_STORE === "postgres" &&
      (!baseline || process.env.REVIEW_OUTREACH_PAUSED !== "true"))
  )
    throw Error("Reviewed clean plan and paused exact baseline required.");
  const pool = new Pool({
    connectionString: databaseConfig(process.env, "migration").connectionString,
    max: 1,
    connectionTimeoutMillis: 10000,
    statement_timeout: 15000,
  });
  try {
    const db = drizzle(pool, { schema }),
      result = args.includes("--verify")
        ? await verifyReviewOutreachPlan(db, plan)
        : await applyReviewOutreachPlan(db, plan, baseline);
    await writeFile(`${output}/result.private.json`, JSON.stringify(result, null, 2), {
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
    "Review outreach import stopped; inspect encrypted private reports. No invitations, messages or providers invoked.",
  );
  process.exitCode = 1;
});
