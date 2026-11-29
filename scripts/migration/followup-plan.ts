import type { FollowupLead, FollowupNotice } from "../../lib/checkout/checkoutFollowup";
import type * as s from "../../lib/db/schema";
import { sha256, type Snapshot } from "./baseline";
import { canonical } from "./review-custom-plan";

export type FollowupImport = {
  environment: "live" | "test";
  leads: (typeof s.followupLeads.$inferInsert)[];
  due: (typeof s.followupDue.$inferInsert)[];
  notices: (typeof s.followupNotices.$inferSelect)[];
};
export type FollowupPlan = {
  version: 1;
  archiveChecksum: string;
  baselineDigest: string | null;
  records: FollowupImport[];
  ignoredOperationalKeys: number;
  rejected: { source: string; reason: string }[];
  digest: string;
};
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9-]{36}$/i.test(v);
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const date = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
const parse = (v: unknown): unknown => (typeof v === "string" ? JSON.parse(v) : v);
export function validFollowupLead(raw: unknown): raw is FollowupLead {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const v = raw as FollowupLead;
  return (
    uuid(v.id) &&
    uuid(v.version) &&
    typeof v.email === "string" &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email) &&
    v.email === v.email.trim().toLowerCase() &&
    typeof v.name === "string" &&
    ["details", "payment_opened", "payment_closed", "checkout_error"].includes(v.stage) &&
    integer(v.createdAt) &&
    integer(v.updatedAt) &&
    v.createdAt <= v.updatedAt &&
    !!v.cart &&
    integer(v.cart.green) &&
    integer(v.cart.cream) &&
    v.cart.green + v.cart.cream > 0 &&
    typeof v.marketingConsent === "boolean" &&
    (v.marketingConsent
      ? date(v.consentAt) && v.consentVersion === "2026-09-22"
      : v.consentAt === null && v.consentVersion === null) &&
    (v.ownerClosed === undefined || typeof v.ownerClosed === "boolean") &&
    (v.closed === undefined || typeof v.closed === "boolean")
  );
}
export function planFollowups(
  snapshots: Snapshot[],
  archiveChecksum: string,
  ownership: Record<string, "live" | "test">,
  baseline?: FollowupPlan,
): FollowupPlan {
  const plan: FollowupPlan = {
    version: 1,
    archiveChecksum,
    baselineDigest: baseline?.digest ?? null,
    records: [],
    rejected: [],
    ignoredOperationalKeys: 0,
    digest: "",
  };
  const groups = new Map<"live" | "test", FollowupImport>(),
    seen = new Set<string>();
  for (const row of snapshots) {
    try {
      if (seen.has(row.key) || row.unstable || !date(row.observedAt))
        throw new Error("duplicate-or-unstable-followup-source");
      seen.add(row.key);
      if (/^smelt:followup:v1:(rate:[a-f0-9]{64}|lock)$/.test(row.key)) {
        if (row.type !== "string" || !date(row.expiresAt))
          throw new Error("invalid-operational-followup-key");
        plan.ignoredOperationalKeys++;
        continue;
      }
      const environment = ownership[row.key];
      if (environment !== "live" && environment !== "test")
        throw new Error("unapproved-followup-environment");
      const leadMatch = /^smelt:followup:v1:checkout:([a-f0-9-]{36})$/i.exec(row.key);
      const noticeMatch = /^smelt:followup:v1:notice:([a-f0-9]{64})$/.exec(row.key);
      const queue = /^smelt:followup:v1:(due|customer-due)$/.exec(row.key);
      if (!leadMatch && !noticeMatch && !queue) throw new Error("unknown-followup-source");
      const group = groups.get(environment) ?? { environment, leads: [], notices: [], due: [] };
      if (queue) {
        if (row.type !== "zset" || row.expiresAt !== null || !Array.isArray(row.logical))
          throw new Error("invalid-followup-queue");
        const members = new Set<string>();
        for (const pair of row.logical as unknown[]) {
          if (
            !Array.isArray(pair) ||
            pair.length !== 2 ||
            !uuid(pair[0]) ||
            members.has(pair[0]) ||
            !integer(Number(pair[1]))
          )
            throw new Error("invalid-followup-queue-member");
          members.add(pair[0]);
          const parent = ownership[`smelt:followup:v1:checkout:${pair[0]}`];
          if (parent && parent !== environment)
            throw new Error("followup-queue-environment-mismatch");
          group.due.push({
            environment,
            kind: queue[1] === "due" ? "owner" : "customer",
            id: pair[0],
            dueAt: new Date(Number(pair[1])).toISOString(),
          });
        }
      } else {
        if (
          row.type !== "string" ||
          !date(row.expiresAt) ||
          Date.parse(row.expiresAt) <= Date.parse(row.observedAt)
        )
          throw new Error("invalid-followup-expiry-or-shape");
        const payload = parse(row.logical);
        if (leadMatch) {
          if (!validFollowupLead(payload) || payload.id !== leadMatch[1])
            throw new Error("invalid-followup-lead");
          group.leads.push({
            environment,
            id: payload.id,
            payload,
            expiresAt: new Date(row.expiresAt).toISOString(),
          });
        } else {
          const v = payload as FollowupNotice;
          if (
            !v ||
            !validFollowupLead(v.lead) ||
            sha256(v.lead.email) !== noticeMatch![1] ||
            !integer(v.startedAt) ||
            typeof v.delivered !== "boolean" ||
            !v.message ||
            !["from", "to", "subject", "text"].every(
              (k) =>
                typeof v.message[k as keyof typeof v.message] === "string" &&
                v.message[k as keyof typeof v.message],
            )
          )
            throw new Error("invalid-followup-notice");
          group.notices.push({
            environment,
            emailHash: noticeMatch![1],
            payload: v,
            expiresAt: new Date(row.expiresAt).toISOString(),
            state: v.delivered ? "accepted" : "manual_review",
            attempts: 0,
            availableAt: null,
            deadlineAt: new Date(v.startedAt + 23 * 3600000).toISOString(),
            leaseToken: null,
            leaseUntil: null,
            reason: v.delivered ? null : "imported_ambiguous_delivery",
          });
        }
      }
      groups.set(environment, group);
    } catch (error) {
      plan.rejected.push({
        source: row.key,
        reason: error instanceof Error ? error.message : "invalid-followup-source",
      });
    }
  }
  for (const old of baseline?.records ?? []) {
    if (!groups.has(old.environment))
      groups.set(old.environment, {
        environment: old.environment,
        leads: [],
        due: [],
        notices: [],
      });
  }
  plan.records = [...groups.values()].sort((a, b) => a.environment.localeCompare(b.environment));
  for (const row of plan.records) {
    row.leads.sort((a, b) => a.id.localeCompare(b.id));
    row.notices.sort((a, b) => a.emailHash.localeCompare(b.emailHash));
    row.due.sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
  }
  // Terminal notices cannot become pending or change their frozen identity.
  for (const old of baseline?.records ?? []) {
    const next = plan.records.find((v) => v.environment === old.environment)!;
    for (const notice of old.notices) {
      const updated = next.notices.find((v) => v.emailHash === notice.emailHash);
      if (
        updated &&
        ((notice.state === "accepted" && updated.state !== "accepted") ||
          canonical(notice.payload.message) !== canonical(updated.payload.message) ||
          notice.payload.startedAt !== updated.payload.startedAt ||
          notice.payload.lead.version !== updated.payload.lead.version ||
          notice.expiresAt !== updated.expiresAt)
      )
        plan.rejected.push({
          source: `notice:${notice.emailHash}`,
          reason: "notice-terminal-or-frozen-identity-reset",
        });
    }
    for (const lead of old.leads) {
      const updated = next.leads.find((v) => v.id === lead.id);
      if (
        updated &&
        (updated.payload.updatedAt < lead.payload.updatedAt ||
          (updated.payload.email === lead.payload.email &&
            (updated.payload.createdAt !== lead.payload.createdAt ||
              ((lead.payload.ownerClosed || lead.payload.closed) &&
                !(updated.payload.ownerClosed || updated.payload.closed)))))
      )
        plan.rejected.push({
          source: `lead:${lead.id}`,
          reason: "followup-history-or-terminal-reset",
        });
    }
  }
  plan.digest = sha256(canonical({ ...plan, digest: undefined }));
  return plan;
}
