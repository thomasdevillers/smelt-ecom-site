/** Read-only replacement for the completed legacy one-off campaign's history.
 * It never fetches providers, rotates invitations or writes business records. */
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { and, eq } from "drizzle-orm";
import { databaseConfig } from "../lib/db/config";
import * as s from "../lib/db/schema";
import { reviewOutreachStore } from "../lib/reviewOutreachPersistence";
async function main() {
  const args = process.argv.slice(2);
  if (
    args.length !== 2 ||
    args.some(
      (arg) =>
        !/^--environment=(live|test)$/.test(arg) && !/^--campaign=\d{4}-\d{2}-\d{2}$/.test(arg),
    ) ||
    args.filter((arg) => arg.startsWith("--environment=")).length !== 1 ||
    args.filter((arg) => arg.startsWith("--campaign=")).length !== 1
  )
    throw Error("Explicit --environment=live|test and --campaign=YYYY-MM-DD required.");
  if (reviewOutreachStore() !== "postgres")
    throw Error("Review outreach SQL history is not selected.");
  const environment = args.find((arg) => arg.startsWith("--environment="))!.split("=")[1] as
      "live" | "test",
    campaign = args.find((arg) => arg.startsWith("--campaign="))!.split("=")[1];
  const pool = new Pool({
    connectionString: databaseConfig(process.env).connectionString,
    max: 1,
    connectionTimeoutMillis: 10000,
    options: "-c default_transaction_read_only=on",
  });
  try {
    const rows = await drizzle(pool, { schema: s })
      .select()
      .from(s.reviewCampaignHistory)
      .where(
        and(
          eq(s.reviewCampaignHistory.environment, environment),
          eq(s.reviewCampaignHistory.campaign, campaign),
        ),
      );
    const statuses: Record<string, number> = {};
    for (const row of rows.filter((row) => row.kind === "delivery"))
      statuses[row.payload.status] = (statuses[row.payload.status] ?? 0) + 1;
    console.log(
      JSON.stringify(
        {
          environment,
          campaign,
          requestReceipts: rows.filter((row) => row.kind === "request").length,
          deliveryObservations: rows.filter((row) => row.kind === "delivery").length,
          statuses,
          sourceWrites: false,
          providerCalls: 0,
          messagesSent: 0,
        },
        null,
        2,
      ),
    );
  } finally {
    await pool.end();
  }
}
main().catch(() => {
  console.error(
    "Read-only review campaign history stopped; no recipient, invitation-token or provider-ID data logged.",
  );
  process.exitCode = 1;
});
