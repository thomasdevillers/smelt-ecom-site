import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { databaseConfig } from "../../lib/db/config";
import * as schema from "../../lib/db/schema";
import { readReviewCustomSource } from "./review-custom-source";
import { planCartVouchers, type CartVoucherPlan } from "./cart-voucher-plan";
import { applyCartVoucherPlan, verifyCartVoucherPlan } from "./cart-voucher-write";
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
      /^smelt:(cart-email|vouchers):/,
    );
  let baseline: CartVoucherPlan | undefined;
  const priors = args.filter((arg) => arg.startsWith("--reconcile-from="));
  if (priors.length > 1) throw Error("One baseline only.");
  if (priors.length) {
    const rows = [];
    for await (const row of decryptArchive(
      resolve(privatePath(priors[0].slice("--reconcile-from=".length)), "plan.jsonl.gz.aes"),
      key,
    ))
      rows.push(row);
    baseline = rows[0] as CartVoucherPlan;
    if (
      rows.length !== 1 ||
      baseline.digest !== sha256(canonical({ ...baseline, digest: undefined }))
    )
      throw Error("Invalid baseline.");
  }
  const plan = planCartVouchers(source.snapshots, source.archiveChecksum, baseline),
    output = resolve(privatePath(captureArg), `cart-vouchers-${Date.now()}`);
  await privateDirectory(output);
  await encryptArchive(
    `${output}/plan.jsonl.gz.aes`,
    key,
    (async function* () {
      yield plan;
    })(),
  );
  const receipts = plan.records.flatMap((row) => row.receipts),
    reservations = plan.records.flatMap((row) => row.reservations);
  const summary = {
    plan: plan.digest,
    namespaces: plan.records.length,
    campaigns: plan.records.reduce((n, row) => n + row.campaigns.length, 0),
    links: plan.records.reduce((n, row) => n + row.links.length, 0),
    receipts: receipts.length,
    accepted: receipts.filter((row) => row.state === "accepted").length,
    held: receipts.filter((row) => row.state === "manual_review").length,
    voucherBodies: plan.records.reduce((n, row) => n + row.bodies.length, 0),
    paidReservations: reservations.filter((row) => row.state === "paid").length,
    unknownPointers: reservations.filter((row) => row.state === "unknown").length,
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
  const selected =
      process.env.VOUCHER_STORE === "postgres" || process.env.CART_EMAIL_STORE === "postgres",
    paused = [
      "VOUCHERS_PAUSED",
      "CART_EMAILS_PAUSED",
      "ORDER_PAUSED",
      "PAYSTACK_EVENT_PAUSED",
      "COUPONS_PAUSED",
      "FOLLOWUPS_PAUSED",
      "REVIEW_OUTREACH_PAUSED",
    ].every((name) => process.env[name] === "true");
  if (
    plan.rejected.length ||
    !args.includes(`--plan=${plan.digest}`) ||
    (args.includes("--apply") && ((baseline && !paused) || (selected && (!baseline || !paused))))
  )
    throw Error("Reviewed clean financial plan and paused exact baseline required.");
  const pool = new Pool({
    connectionString: databaseConfig(process.env, "migration").connectionString,
    max: 1,
    connectionTimeoutMillis: 10000,
    statement_timeout: 15000,
  });
  try {
    const db = drizzle(pool, { schema }),
      result = args.includes("--verify")
        ? await verifyCartVoucherPlan(db, plan)
        : await applyCartVoucherPlan(db, plan, baseline);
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
    "Cart/voucher import stopped; inspect encrypted private reports. No balances reset, rewards issued or providers invoked.",
  );
  process.exitCode = 1;
});
