import type * as s from "../../lib/db/schema";
import type {
  ReviewOutreachReceipt,
  ReviewOutreachMessage,
  ReviewCampaignReceipt,
  ReviewCampaignDelivery,
} from "../../lib/reviewOutreachTypes";
import { sha256, type Snapshot } from "./baseline";
import { canonical } from "./review-custom-plan";
export type ReviewOutreachImport = {
  environment: "live" | "test";
  receipts: (typeof s.reviewOutreachReceipts.$inferSelect)[];
  history: (typeof s.reviewCampaignHistory.$inferSelect)[];
};
export type ReviewOutreachPlan = {
  version: 1;
  archiveChecksum: string;
  baselineDigest: string | null;
  records: ReviewOutreachImport[];
  ignoredOperationalKeys: number;
  rejected: { source: string; reason: string }[];
  digest: string;
};
const date = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
const message = (v: unknown): v is ReviewOutreachMessage =>
  !!v &&
  typeof v === "object" &&
  ["from", "to", "subject", "text", "html"].every(
    (k) =>
      typeof (v as Record<string, unknown>)[k] === "string" && (v as Record<string, unknown>)[k],
  );
const validReceipt = (v: ReviewOutreachReceipt) =>
  v &&
  typeof v === "object" &&
  (v.status === "accepted"
    ? typeof v.id === "string" && !!v.id && date(v.acceptedAt)
    : v.status === "pending"
      ? Number.isSafeInteger(v.startedAt) && v.startedAt >= 0 && message(v.message)
      : ["manual", "skipped"].includes(v.status) && "reason" in v && !!v.reason && date(v.at));
export function planReviewOutreach(
  snapshots: Snapshot[],
  archiveChecksum: string,
  baseline?: ReviewOutreachPlan,
): ReviewOutreachPlan {
  const plan: ReviewOutreachPlan = {
      version: 1,
      archiveChecksum,
      baselineDigest: baseline?.digest ?? null,
      records: [],
      ignoredOperationalKeys: 0,
      rejected: [],
      digest: "",
    },
    groups = new Map<"live" | "test", ReviewOutreachImport>(),
    seen = new Set<string>();
  for (const row of snapshots) {
    try {
      if (seen.has(row.key) || row.unstable || !date(row.observedAt))
        throw Error("duplicate-or-unstable-outreach-source");
      seen.add(row.key);
      if (/^smelt:review-outreach:v1:(live|test):(request-lock|reward-lock)$/.test(row.key)) {
        if (row.type !== "string" || !date(row.expiresAt))
          throw Error("invalid-outreach-operational-lock");
        plan.ignoredOperationalKeys++;
        continue;
      }
      const outreach = /^smelt:review-outreach:v1:(live|test):(request|reward):(.+)$/.exec(row.key),
        campaign =
          /^smelt:review-refund-campaign:v1:(live|test):(\d{4}-\d{2}-\d{2}):(request|delivery):([a-f0-9]{64})$/.exec(
            row.key,
          );
      if (!outreach && !campaign) throw Error("unknown-review-outreach-source");
      if (row.type !== "string" || row.expiresAt !== null)
        throw Error("invalid-outreach-source-shape-or-expiry");
      const environment = (outreach ?? campaign)![1] as "live" | "test",
        group = groups.get(environment) ?? { environment, receipts: [], history: [] },
        payload = (
          typeof row.logical === "string" ? JSON.parse(row.logical) : row.logical
        ) as ReviewOutreachReceipt;
      if (outreach) {
        const kind = outreach[2] as "request" | "reward",
          id = outreach[3];
        if (
          (kind === "request" && !/^[a-f0-9]{64}$/.test(id)) ||
          !id ||
          id.length > 256 ||
          !validReceipt(payload)
        )
          throw Error("invalid-review-outreach-receipt");
        let idempotencyKey = kind === "request" ? `review-request/${id}` : `review-reward/${id}`;
        if (payload.campaign) {
          const prefix = new RegExp(
            `^smelt:review-refund-campaign:v1:${environment}:(\\d{4}-\\d{2}-\\d{2})$`,
          ).exec(payload.campaign);
          if (kind !== "request" || !prefix)
            throw Error("unknown-original-outreach-campaign-identity");
          idempotencyKey = `review-refund/${prefix[1]}/${id}`;
        }
        const old = baseline?.records
            .find((r) => r.environment === environment)
            ?.receipts.find((r) => r.kind === kind && r.id === id),
          firstAttemptAt =
            payload.status === "pending"
              ? new Date(payload.startedAt).toISOString()
              : (old?.firstAttemptAt ?? null);
        group.receipts.push({
          environment,
          kind,
          id,
          idempotencyKey,
          payload,
          state:
            payload.status === "accepted"
              ? "accepted"
              : payload.status === "pending"
                ? "manual_review"
                : "terminal",
          message: payload.status === "pending" ? payload.message : (old?.message ?? null),
          firstAttemptAt,
          deadlineAt: firstAttemptAt
            ? new Date(Date.parse(firstAttemptAt) + 23 * 3600000).toISOString()
            : null,
          availableAt: null,
          attempts: 0,
          leaseToken: null,
          leaseUntil: null,
          reason: payload.status === "pending" ? "imported_ambiguous_delivery" : null,
        });
      } else {
        const day = campaign![2],
          kind = campaign![3] as "request" | "delivery";
        if (
          !date(`${day}T00:00:00Z`) ||
          new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day
        )
          throw Error("invalid-review-campaign-date");
        const value = payload as unknown as ReviewCampaignReceipt & ReviewCampaignDelivery;
        if (
          kind === "request"
            ? !validReceipt(payload) ||
              (payload.status !== "accepted" && payload.status !== "pending") ||
              (payload.status === "accepted" &&
                payload.campaign !== `smelt:review-refund-campaign:v1:${environment}:${day}`)
            : !value ||
              typeof value.id !== "string" ||
              !value.id ||
              typeof value.status !== "string" ||
              !value.status ||
              !date(value.checkedAt)
        )
          throw Error("invalid-review-campaign-history");
        group.history.push({
          environment,
          campaign: day,
          kind,
          referenceHash: campaign![4],
          payload: payload as ReviewCampaignReceipt | ReviewCampaignDelivery,
        });
      }
      groups.set(environment, group);
    } catch (error) {
      plan.rejected.push({
        source: row.key,
        reason: error instanceof Error ? error.message : "invalid-outreach-source",
      });
    }
  }
  plan.records = [...groups.values()].sort((a, b) => a.environment.localeCompare(b.environment));
  for (const row of plan.records) {
    row.receipts.sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
    row.history.sort((a, b) =>
      `${a.campaign}:${a.kind}:${a.referenceHash}`.localeCompare(
        `${b.campaign}:${b.kind}:${b.referenceHash}`,
      ),
    );
    for (const entry of row.history) {
      const request =
        entry.kind === "request"
          ? entry
          : row.history.find(
              (v) =>
                v.kind === "request" &&
                v.campaign === entry.campaign &&
                v.referenceHash === entry.referenceHash,
            );
      const receipt = row.receipts.find(
        (v) => v.kind === "request" && v.id === entry.referenceHash,
      );
      const outreachPayload = receipt ? { ...receipt.payload } : null,
        campaignPayload = request ? { ...request.payload } : null;
      if (outreachPayload?.status === "pending" && campaignPayload?.status === "pending") {
        // The one-off sender added campaign ownership to the scheduler copy,
        // while retaining the same frozen pending body in its campaign copy.
        delete outreachPayload.campaign;
        delete (campaignPayload as ReviewOutreachReceipt).campaign;
      }
      if (
        !request ||
        !receipt ||
        receipt.payload.campaign !==
          `smelt:review-refund-campaign:v1:${row.environment}:${entry.campaign}` ||
        canonical(outreachPayload) !== canonical(campaignPayload) ||
        (entry.kind === "delivery" &&
          (request.payload.status !== "accepted" ||
            (entry.payload as ReviewCampaignDelivery).id !== request.payload.id))
      )
        plan.rejected.push({
          source: `${row.environment}:${entry.campaign}:${entry.kind}:${entry.referenceHash}`,
          reason: "review-campaign-outreach-link-mismatch",
        });
    }
  }
  for (const old of baseline?.records ?? []) {
    const next = plan.records.find((v) => v.environment === old.environment);
    if (
      !next ||
      old.receipts.some((v) => {
        const updated = next.receipts.find((n) => n.kind === v.kind && n.id === v.id);
        return (
          !updated ||
          updated.idempotencyKey !== v.idempotencyKey ||
          (v.state !== "manual_review" && canonical(updated) !== canonical(v)) ||
          updated.firstAttemptAt !== v.firstAttemptAt ||
          (v.message && canonical(updated.message) !== canonical(v.message))
        );
      }) ||
      old.history.some((v) => {
        const updated = next.history.find(
          (n) =>
            n.campaign === v.campaign && n.kind === v.kind && n.referenceHash === v.referenceHash,
        );
        return !updated || canonical(updated) !== canonical(v);
      })
    )
      plan.rejected.push({
        source: old.environment,
        reason: "review-outreach-history-reset-needs-review",
      });
  }
  plan.digest = sha256(canonical({ ...plan, digest: undefined }));
  return plan;
}
