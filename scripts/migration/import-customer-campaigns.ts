import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { databaseConfig } from "../../lib/db/config";
import * as schema from "../../lib/db/schema";
import { readReviewCustomSource } from "./review-custom-source";
import { planCustomerCampaigns, type CustomerCampaignPlan } from "./customer-campaign-plan";
import { applyCustomerCampaignPlan, verifyCustomerCampaignPlan } from "./customer-campaign-write";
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
      /^smelt:customer-thank-you:/,
    );
  const priors = args.filter((arg) => arg.startsWith("--reconcile-from="));
  if (priors.length > 1) throw Error("One baseline only.");
  let baseline: CustomerCampaignPlan | undefined;
  if (priors.length) {
    const rows = [];
    for await (const row of decryptArchive(
      resolve(privatePath(priors[0].slice("--reconcile-from=".length)), "plan.jsonl.gz.aes"),
      key,
    ))
      rows.push(row);
    baseline = rows[0] as CustomerCampaignPlan;
    if (
      rows.length !== 1 ||
      baseline.digest !== sha256(canonical({ ...baseline, digest: undefined }))
    )
      throw Error("Invalid baseline.");
  }
  const plan = planCustomerCampaigns(source.snapshots, source.archiveChecksum, baseline),
    output = resolve(privatePath(captureArg), `customer-campaigns-${Date.now()}`);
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
    campaigns: plan.records.length,
    recipients: receipts.length,
    accepted: receipts.filter((row) => row.payload.status === "accepted").length,
    permanentlyBlocked: receipts.filter((row) => row.payload.status !== "accepted").length,
    counters: plan.records.reduce((n, row) => n + row.attempts.length, 0),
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
    (args.includes("--apply") && baseline && process.env.CUSTOMER_CAMPAIGNS_PAUSED !== "true") ||
    (args.includes("--apply") &&
      process.env.CUSTOMER_CAMPAIGN_STORE === "postgres" &&
      (!baseline || process.env.CUSTOMER_CAMPAIGNS_PAUSED !== "true"))
  )
    throw Error("Reviewed plan and paused exact baseline required.");
  const pool = new Pool({
    connectionString: databaseConfig(process.env, "migration").connectionString,
    max: 1,
    connectionTimeoutMillis: 10000,
    statement_timeout: 15000,
  });
  try {
    const db = drizzle(pool, { schema }),
      result = args.includes("--verify")
        ? await verifyCustomerCampaignPlan(db, plan)
        : await applyCustomerCampaignPlan(db, plan, baseline);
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
    "Customer campaign import stopped; inspect encrypted private reports. No messages or provider actions attempted.",
  );
  process.exitCode = 1;
});
