import { Resend } from "resend";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type * as schema from "./db/schema";
import { restockDomain, type RestockJob } from "./db/restock";
import { restockPaused, restockStore } from "./restockPersistence";
import { paystackEnvironment } from "./payments/paystackEventConfig";
type Database = PgDatabase<PgQueryResultHKT, typeof schema>;
type Delivery = { state: "accepted"; id: string } | { state: "rejected"; retryable: boolean };
export async function processRestockConfirmations(
  db: Database,
  environment: "live" | "test",
  send: (job: RestockJob) => Promise<Delivery>,
  id?: string,
  clock?: () => Date,
) {
  const domain = restockDomain(db, environment, clock),
    start = Date.now();
  const result = { accepted: 0, retried: 0, manualReview: 0, acceptancePersistenceFailed: 0 };
  for (let i = 0; i < (id ? 1 : 10) && Date.now() - start < 150000; i++) {
    const job = await domain.claim(id);
    if (!job) break;
    let outcome: Delivery;
    try {
      outcome = await send(job);
    } catch {
      await domain.failed(job, false, "provider-outcome-unknown");
      result.manualReview++;
      continue;
    }
    if (outcome.state === "accepted") {
      try {
        await domain.accepted(job, outcome.id);
        result.accepted++;
      } catch {
        result.acceptancePersistenceFailed++;
        break;
      }
    } else {
      const state = await domain.failed(
        job,
        outcome.retryable,
        outcome.retryable ? "provider-explicit-rate-rejection" : "provider-explicit-rejection",
      );
      if (state === "retry") result.retried++;
      else result.manualReview++;
    }
  }
  return { ...result, states: await domain.counts() };
}
export async function runRestockConfirmations(id?: string) {
  if (restockStore() !== "postgres" || restockPaused()) return { skipped: true };
  const { postgresStore } = await import("./db/client");
  const store = postgresStore(),
    environment = paystackEnvironment();
  const cleanup = await restockDomain(store.db, environment).cleanup();
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) throw new Error("Restock provider is not configured.");
  return {
    ...(await processRestockConfirmations(
      store.db,
      environment,
      async (job) => {
        if (!job.message) throw new Error("Restock message is missing.");
        const options = { idempotencyKey: job.id, signal: AbortSignal.timeout(15000) };
        // Keep SDK payload conversion, notably replyTo -> reply_to, unchanged.
        const result = await new Resend(apiKey).emails.send(job.message, options);
        if (typeof result.data?.id === "string" && result.data.id)
          return { state: "accepted", id: result.data.id };
        const status = result.error?.statusCode,
          name = result.error?.name;
        if (status === 429 && ["rate_limit_exceeded", "daily_quota_exceeded"].includes(name ?? ""))
          return { state: "rejected", retryable: true };
        if (
          typeof status === "number" &&
          status >= 400 &&
          status < 500 &&
          status !== 408 &&
          status !== 409
        )
          return { state: "rejected", retryable: false };
        throw new Error("Ambiguous restock provider outcome.");
      },
      id,
    )),
    ...cleanup,
  };
}
