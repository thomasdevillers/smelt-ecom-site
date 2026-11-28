import { sha256, type Snapshot } from "./baseline";
import { canonical } from "./review-custom-plan";
import type { RestockSignup } from "../../lib/restock";
import type { EmailRestockSignup } from "../../lib/restockEmail";
import { restockConfirmationId } from "../../lib/restockPersistence";
import type { RestockJob } from "../../lib/db/restock";
export interface RestockImport {
  environment: "live" | "test";
  sourceKey: string;
  channel: "whatsapp" | "email";
  expiresAt: string | null;
  requests: { id: string; sourceId: string; payload: RestockSignup | EmailRestockSignup }[];
  jobs: RestockJob[];
}
export interface RestockPlan {
  version: 1;
  archiveChecksum: string;
  baselineDigest: string | null;
  records: RestockImport[];
  ignoredOperationalKeys: number;
  rejected: { source: string; reason: string }[];
  digest: string;
}
const date = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
const parse = (value: unknown): unknown => (typeof value === "string" ? JSON.parse(value) : value);
export function planRestock(
  snapshots: Snapshot[],
  archiveChecksum: string,
  baseline?: RestockPlan,
): RestockPlan {
  const plan: RestockPlan = {
    version: 1,
    archiveChecksum,
    baselineDigest: baseline?.digest ?? null,
    records: [],
    ignoredOperationalKeys: 0,
    rejected: [],
    digest: "",
  };
  const seen = new Set<string>();
  for (const row of snapshots) {
    try {
      if (seen.has(row.key) || row.unstable)
        throw new Error("duplicate-or-unstable-restock-source");
      seen.add(row.key);
      // Existing rate-limit counters remain on Redis, not business records.
      if (
        /^smelt:restock-email:v1:(live|test):(ip|email):[a-f0-9]{64}$/.test(row.key) ||
        /^smelt:restock:v1:(live|test):[^:]+:rate:[a-f0-9]{64}$/.test(row.key)
      ) {
        if (
          row.type !== "string" ||
          row.expiresAt === null ||
          !date(row.expiresAt) ||
          !/^\d+$/.test(String(row.logical))
        )
          throw new Error("invalid-operational-counter");
        plan.ignoredOperationalKeys++;
        continue;
      }
      const email = /^smelt:restock-email:v1:(live|test)$/.exec(row.key);
      const whatsapp = /^smelt:restock:v1:(live|test):([^:]+)$/.exec(row.key);
      if (!email && !whatsapp) throw new Error("unknown-restock-namespace-needs-review");
      if (
        row.type !== "hash" ||
        !Array.isArray(row.logical) ||
        !date(row.observedAt) ||
        (row.expiresAt !== null && !date(row.expiresAt)) ||
        (email && row.expiresAt !== null)
      )
        throw new Error("invalid-restock-list-shape-or-expiry");
      const environment = (email ?? whatsapp)![1] as "live" | "test";
      const old = baseline?.records.find(
        (value) => value.sourceKey === row.key && value.environment === environment,
      );
      const record: RestockImport = {
        environment,
        sourceKey: row.key,
        channel: email ? "email" : "whatsapp",
        expiresAt: row.expiresAt,
        requests: [],
        jobs: [],
      };
      const ids = new Set<string>();
      for (const pair of row.logical as unknown[]) {
        if (
          !Array.isArray(pair) ||
          pair.length !== 2 ||
          typeof pair[0] !== "string" ||
          !/^[a-f0-9]{64}$/.test(pair[0]) ||
          ids.has(pair[0])
        )
          throw new Error("invalid-or-duplicate-restock-id");
        ids.add(pair[0]);
        const raw = parse(pair[1]);
        if (!raw || typeof raw !== "object" || Array.isArray(raw))
          throw new Error("invalid-restock-signup");
        const value = raw as RestockSignup & EmailRestockSignup;
        if (
          value.id !== pair[0] ||
          !date(value.createdAt) ||
          (value.notifiedAt !== undefined &&
            value.notifiedAt !== null &&
            !date(value.notifiedAt)) ||
          typeof value.consent !== "string" ||
          !value.consent
        )
          throw new Error("invalid-restock-business-history");
        if (email) {
          if (
            typeof value.email !== "string" ||
            value.email !== value.email.trim().toLowerCase() ||
            !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(value.email) ||
            value.email.length > 254 ||
            !value.quantities ||
            !["green", "cream"].every((colour) => {
              const qty = value.quantities[colour as "green" | "cream"];
              return Number.isSafeInteger(qty) && qty >= 0 && qty <= 99;
            }) ||
            value.quantities.green + value.quantities.cream <= 0 ||
            sha256(`${value.email}:${value.quantities.green}:${value.quantities.cream}`) !==
              value.id ||
            !Array.isArray(value.waitingColours) ||
            !value.waitingColours.length ||
            new Set(value.waitingColours).size !== value.waitingColours.length ||
            value.waitingColours.some(
              (colour) => !["green", "cream"].includes(colour) || value.quantities[colour] <= 0,
            )
          )
            throw new Error("invalid-email-restock-signup");
        } else if (
          !["green", "cream"].includes(value.colour) ||
          typeof value.phone !== "string" ||
          !/^\d{9,15}$/.test(value.phone) ||
          sha256(`${value.colour}:${value.phone}`) !== value.id
        )
          throw new Error("invalid-whatsapp-restock-signup");
        const id = sha256(`phase6:restock:${environment}:${row.key}:${value.id}`);
        record.requests.push({
          id,
          sourceId: value.id,
          payload: raw as RestockSignup | EmailRestockSignup,
        });
        if (!email) continue;
        const receipt = value.confirmation,
          jobId = restockConfirmationId(environment, value.id, value.createdAt);
        const prior = old?.jobs.find((job) => job.id === jobId);
        const job: RestockJob = {
          environment,
          id: jobId,
          signupId: id,
          state: "manual_review",
          message: null,
          providerId: null,
          firstAttemptAt: null,
          deadlineAt: null,
          availableAt: null,
          acceptedAt: null,
          attempts: 0,
          leaseToken: null,
          leaseUntil: null,
          reason: "imported-unattempted-needs-review",
          recordedAt: prior?.recordedAt ?? row.observedAt,
        };
        if (receipt?.status === "accepted") {
          if (typeof receipt.id !== "string" || !receipt.id || !date(receipt.acceptedAt))
            throw new Error("invalid-restock-acceptance");
          job.state = "accepted";
          job.providerId = receipt.id;
          job.acceptedAt = receipt.acceptedAt;
          job.reason = null;
          job.firstAttemptAt = prior?.firstAttemptAt ?? null;
          job.deadlineAt = prior?.deadlineAt ?? null;
        } else if (receipt?.status === "pending") {
          const message = receipt.message;
          if (
            !Number.isSafeInteger(receipt.startedAt) ||
            receipt.startedAt <= 0 ||
            !message ||
            ["from", "to", "replyTo", "subject", "text", "html"].some(
              (key) =>
                typeof message[key as keyof typeof message] !== "string" ||
                !message[key as keyof typeof message],
            ) ||
            message.to !== value.email
          )
            throw new Error("invalid-restock-original-pending-message");
          job.message = message;
          job.firstAttemptAt = new Date(receipt.startedAt).toISOString();
          job.deadlineAt = new Date(receipt.startedAt + 23 * 3600000).toISOString();
          job.reason = "imported-pending-needs-review";
        } else if (receipt !== null) throw new Error("unknown-restock-confirmation-state");
        if (
          prior &&
          ((prior.state === "accepted" && canonical(prior) !== canonical(job)) ||
            (prior.firstAttemptAt !== null && prior.firstAttemptAt !== job.firstAttemptAt) ||
            (prior.message &&
              job.state === "manual_review" &&
              canonical(prior.message) !== canonical(job.message)))
        )
          throw new Error("restock-terminal-receipt-or-original-window-changed");
        record.jobs.push(job);
      }
      record.requests.sort((a, b) => a.sourceId.localeCompare(b.sourceId));
      record.jobs.sort((a, b) => a.id.localeCompare(b.id));
      if (
        old &&
        (old.requests.some(
          (prior) =>
            !record.requests.some(
              (next) =>
                next.sourceId === prior.sourceId &&
                next.payload.createdAt === prior.payload.createdAt,
            ),
        ) ||
          old.jobs.some((prior) => !record.jobs.some((next) => next.id === prior.id)))
      )
        throw new Error("restock-source-removal-or-recreation-needs-reviewed-reconciliation");
      plan.records.push(record);
    } catch (error) {
      plan.rejected.push({
        source: row.key,
        reason: error instanceof Error ? error.message : "invalid-restock-source",
      });
    }
  }
  for (const old of baseline?.records ?? [])
    if (
      !plan.records.some(
        (row) => row.sourceKey === old.sourceKey && row.environment === old.environment,
      )
    )
      plan.rejected.push({
        source: old.sourceKey,
        reason: "restock-list-removal-needs-reviewed-reconciliation",
      });
  plan.records.sort((a, b) =>
    `${a.environment}:${a.sourceKey}`.localeCompare(`${b.environment}:${b.sourceKey}`),
  );
  plan.digest = sha256(canonical({ ...plan, digest: undefined }));
  return plan;
}
