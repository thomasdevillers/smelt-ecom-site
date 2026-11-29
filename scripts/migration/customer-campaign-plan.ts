import type * as s from "../../lib/db/schema";
import type { CustomerCampaignReceipt } from "../../lib/customerCampaignTypes";
import { sha256, type Snapshot } from "./baseline";
import { canonical } from "./review-custom-plan";
export type CustomerCampaignImport = {
  environment: "live" | "test";
  campaign: string;
  receipts: (typeof s.customerCampaignReceipts.$inferSelect)[];
  attempts: (typeof s.customerCampaignAttempts.$inferSelect)[];
};
export type CustomerCampaignPlan = {
  version: 1;
  archiveChecksum: string;
  baselineDigest: string | null;
  records: CustomerCampaignImport[];
  ignoredOperationalKeys: number;
  rejected: { source: string; reason: string }[];
  digest: string;
};
const date = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
export function planCustomerCampaigns(
  snapshots: Snapshot[],
  archiveChecksum: string,
  baseline?: CustomerCampaignPlan,
): CustomerCampaignPlan {
  const plan: CustomerCampaignPlan = {
      version: 1,
      archiveChecksum,
      baselineDigest: baseline?.digest ?? null,
      records: [],
      ignoredOperationalKeys: 0,
      rejected: [],
      digest: "",
    },
    seen = new Set<string>(),
    groups = new Map<string, CustomerCampaignImport>();
  for (const row of snapshots) {
    try {
      if (seen.has(row.key) || row.unstable || !date(row.observedAt))
        throw Error("duplicate-or-unstable-campaign-source");
      seen.add(row.key);
      const match =
        /^smelt:customer-thank-you:v1:(live|test):([a-z0-9_-]{1,80}):(recipients|attempts:(\d{4}-\d{2}-\d{2})|lock)$/.exec(
          row.key,
        );
      if (!match) throw Error("unknown-customer-campaign-source");
      if (match[3] === "lock") {
        if (row.type !== "string" || !date(row.expiresAt)) throw Error("invalid-campaign-lock");
        plan.ignoredOperationalKeys++;
        continue;
      }
      if (row.expiresAt !== null) throw Error("unexpected-customer-campaign-expiry");
      const environment = match[1] as "live" | "test",
        campaign = match[2],
        id = `${environment}:${campaign}`,
        group = groups.get(id) ?? { environment, campaign, receipts: [], attempts: [] };
      if (match[3] === "recipients") {
        if (row.type !== "hash" || !Array.isArray(row.logical))
          throw Error("invalid-campaign-recipient-map");
        const ids = new Set<string>();
        for (const pair of row.logical as unknown[]) {
          if (
            !Array.isArray(pair) ||
            pair.length !== 2 ||
            typeof pair[0] !== "string" ||
            !/^[a-f0-9]{64}$/.test(pair[0]) ||
            ids.has(pair[0])
          )
            throw Error("invalid-campaign-recipient-identity");
          ids.add(pair[0]);
          const value = (
            typeof pair[1] === "string" ? JSON.parse(pair[1]) : pair[1]
          ) as CustomerCampaignReceipt;
          if (
            !value ||
            typeof value !== "object" ||
            typeof value.email !== "string" ||
            value.email !== value.email.trim().toLowerCase() ||
            sha256(value.email) !== pair[0] ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.email) ||
            !Array.isArray(value.references) ||
            !value.references.length ||
            value.references.some((v) => typeof v !== "string" || !v) ||
            !["pending", "accepted", "rejected"].includes(value.status) ||
            !date(value.startedAt) ||
            value.idempotencyKey !==
              `smelt:customer-thank-you:v1:${environment}:${campaign}:${pair[0]}` ||
            (value.status === "accepted" &&
              (!date(value.acceptedAt) || typeof value.emailId !== "string" || !value.emailId)) ||
            (value.message &&
              !["subject", "text", "html"].every(
                (k) => typeof value.message![k as keyof typeof value.message] === "string",
              ))
          )
            throw Error("invalid-customer-campaign-receipt");
          group.receipts.push({
            environment,
            campaign,
            recipientHash: pair[0],
            idempotencyKey: value.idempotencyKey,
            payload: value,
            message: value.message ?? null,
          });
        }
      } else {
        if (
          row.type !== "string" ||
          !/^\d+$/.test(String(row.logical)) ||
          !Number.isSafeInteger(Number(row.logical)) ||
          !date(`${match[4]}T00:00:00Z`) ||
          new Date(`${match[4]}T00:00:00Z`).toISOString().slice(0, 10) !== match[4]
        )
          throw Error("invalid-customer-campaign-counter");
        group.attempts.push({
          environment,
          campaign,
          day: match[4],
          attempts: Number(row.logical),
        });
      }
      groups.set(id, group);
    } catch (error) {
      plan.rejected.push({
        source: row.key,
        reason: error instanceof Error ? error.message : "invalid-campaign-source",
      });
    }
  }
  plan.records = [...groups.values()].sort((a, b) =>
    `${a.environment}:${a.campaign}`.localeCompare(`${b.environment}:${b.campaign}`),
  );
  for (const row of plan.records) {
    row.receipts.sort((a, b) => a.recipientHash.localeCompare(b.recipientHash));
    row.attempts.sort((a, b) => a.day.localeCompare(b.day));
    for (const day of new Set(row.receipts.map((v) => v.payload.startedAt.slice(0, 10)))) {
      const count = row.receipts.filter((v) => v.payload.startedAt.slice(0, 10) === day).length,
        counter = row.attempts.find((v) => v.day === day);
      if (!counter || counter.attempts < count)
        plan.rejected.push({
          source: `${row.environment}:${row.campaign}:${day}`,
          reason: "campaign-counter-below-recorded-attempts",
        });
    }
  }
  for (const old of baseline?.records ?? []) {
    const next = plan.records.find(
      (v) => v.environment === old.environment && v.campaign === old.campaign,
    );
    // Legacy accepted/rejected payloads may omit the message that was present
    // while pending. Preserve any previously captured frozen body separately,
    // without inventing one for older receipts that never contained it.
    if (next) {
      for (const receipt of next.receipts) {
        const prior = old.receipts.find((v) => v.recipientHash === receipt.recipientHash);
        if (!prior?.message) continue;
        if (receipt.message && canonical(receipt.message) !== canonical(prior.message))
          plan.rejected.push({
            source: receipt.recipientHash,
            reason: "campaign-frozen-message-changed",
          });
        receipt.message = prior.message;
      }
    }
    if (
      !next ||
      old.receipts.some((v) => {
        const value = next.receipts.find((n) => n.recipientHash === v.recipientHash);
        return (
          !value ||
          (v.payload.status !== "pending" && canonical(value) !== canonical(v)) ||
          value.payload.startedAt !== v.payload.startedAt ||
          value.payload.email !== v.payload.email ||
          canonical(value.payload.references) !== canonical(v.payload.references) ||
          value.idempotencyKey !== v.idempotencyKey ||
          (v.message &&
            value.payload.status === "pending" &&
            canonical(v.message) !== canonical(value.message))
        );
      }) ||
      old.attempts.some(
        (v) => (next.attempts.find((n) => n.day === v.day)?.attempts ?? -1) < v.attempts,
      )
    )
      plan.rejected.push({
        source: `${old.environment}:${old.campaign}`,
        reason: "campaign-history-or-counter-reset",
      });
  }
  plan.digest = sha256(canonical({ ...plan, digest: undefined }));
  return plan;
}
