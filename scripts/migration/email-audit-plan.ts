import { sha256, type Snapshot } from "./baseline";
import { canonical } from "./review-custom-plan";
import type { EmailAuditReport } from "../../lib/admin/emailAudit";
export interface EmailAuditImport {
  environment: "live" | "test";
  report: EmailAuditReport | null;
  handled: Record<string, string>;
}
export interface EmailAuditPlan {
  version: 1;
  archiveChecksum: string;
  baselineDigest: string | null;
  records: EmailAuditImport[];
  rejected: { source: string; reason: string }[];
  digest: string;
}
export const validAuditDate = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
const reference = (value: unknown): value is string =>
  typeof value === "string" &&
  /^smeltp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
export function validAuditReport(value: unknown): value is EmailAuditReport {
  if (!value || typeof value !== "object") return false;
  const report = value as EmailAuditReport;
  return (
    validAuditDate(report.ranAt) &&
    Number.isSafeInteger(report.checked) &&
    report.checked >= 0 &&
    Array.isArray(report.issues) &&
    report.issues.every(
      (issue) =>
        issue &&
        reference(issue.reference) &&
        validAuditDate(issue.createdAt) &&
        [issue.green, issue.cream].every((qty) => Number.isSafeInteger(qty) && qty >= 0) &&
        ["accepted", "pending", "missing"].includes(issue.customer) &&
        (issue.owner === null || ["accepted", "pending", "missing"].includes(issue.owner)),
    )
  );
}
export function planEmailAudit(
  snapshots: Snapshot[],
  archiveChecksum: string,
  baseline?: EmailAuditPlan,
): EmailAuditPlan {
  const plan: EmailAuditPlan = {
    version: 1,
    archiveChecksum,
    baselineDigest: baseline?.digest ?? null,
    records: [],
    rejected: [],
    digest: "",
  };
  const seen = new Set<string>(),
    byEnv = new Map<string, EmailAuditImport>();
  for (const row of snapshots) {
    try {
      if (seen.has(row.key) || row.unstable || row.expiresAt !== null)
        throw new Error("duplicate-unstable-or-expiring-audit-source");
      seen.add(row.key);
      const match = /^smelt:email-audit:v1:(live|test):(latest|handled)$/.exec(row.key);
      if (!match) throw new Error("unknown-audit-namespace");
      const environment = match[1] as "live" | "test";
      const entry = byEnv.get(environment) ?? { environment, report: null, handled: {} };
      if (match[2] === "latest") {
        if (row.type !== "string") throw new Error("invalid-report-source-type");
        const report = typeof row.logical === "string" ? JSON.parse(row.logical) : row.logical;
        if (!validAuditReport(report)) throw new Error("invalid-audit-report");
        entry.report = report;
      } else {
        if (row.type !== "hash" || !Array.isArray(row.logical))
          throw new Error("invalid-handled-source-type");
        for (const pair of row.logical as unknown[]) {
          if (
            !Array.isArray(pair) ||
            pair.length !== 2 ||
            !reference(pair[0]) ||
            !validAuditDate(pair[1]) ||
            Object.hasOwn(entry.handled, pair[0])
          )
            throw new Error("invalid-handled-marker");
          entry.handled[pair[0]] = pair[1];
        }
      }
      byEnv.set(environment, entry);
    } catch (error) {
      plan.rejected.push({
        source: row.key,
        reason: error instanceof Error ? error.message : "invalid-audit-source",
      });
    }
  }
  plan.records = [...byEnv.values()].sort((a, b) => a.environment.localeCompare(b.environment));
  for (const old of baseline?.records ?? []) {
    const next = byEnv.get(old.environment);
    if (
      !next ||
      (old.report &&
        (!next.report || Date.parse(next.report.ranAt) < Date.parse(old.report.ranAt))) ||
      Object.entries(old.handled).some(([ref, at]) => next.handled[ref] !== at)
    )
      plan.rejected.push({
        source: `smelt:email-audit:v1:${old.environment}`,
        reason: "audit-history-removal-or-rewrite-needs-review",
      });
  }
  plan.digest = sha256(canonical({ ...plan, digest: undefined }));
  return plan;
}
