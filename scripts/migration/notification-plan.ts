/** Offline receipt planning. Ownership is explicit; an accepted provider receipt
 * is terminal even when its order reference or historical timestamps are unknown. */
import { sha256, type Snapshot } from "./baseline";
import { canonical } from "./review-custom-plan";
import type {
  OrderNotificationAudience,
  OrderNotificationMessage,
} from "../../lib/orderNotificationTypes";
import { ORDER_NOTIFICATION_RETRY_WINDOW } from "../../lib/orderNotificationTypes";

type Mode = "live" | "test";
export interface NotificationImport {
  environment: Mode;
  id: string;
  audience: OrderNotificationAudience;
  sourceKey: string;
  orderReference: string | null;
  state: "accepted" | "manual_review";
  providerId: string | null;
  message: OrderNotificationMessage | null;
  firstAttemptAt: string | null;
  deadlineAt: string | null;
  acceptedAt: string | null;
  reason: string | null;
  sourcePayload: Record<string, unknown>;
}
export interface NotificationPlan {
  version: 1;
  archiveChecksum: string;
  baselineDigest: string | null;
  records: NotificationImport[];
  rejected: { source: string; reason: string }[];
  digest: string;
}
const identity = (row: NotificationImport) => `${row.environment}:${row.id}`;
const date = (value: unknown) => {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)))
    throw new Error("invalid-receipt-timestamp");
  return new Date(value).toISOString();
};
export function planNotificationReceipts(
  snapshots: Snapshot[],
  archiveChecksum: string,
  ownership: Record<string, Mode>,
  references: Partial<Record<Mode, string[]>> = {},
  baseline?: NotificationPlan,
): NotificationPlan {
  const plan: NotificationPlan = {
    version: 1,
    archiveChecksum,
    baselineDigest: baseline?.digest ?? null,
    records: [],
    rejected: [],
    digest: "",
  };
  const byHash = new Map<string, string>(),
    seen = new Set<string>();
  for (const environment of ["live", "test"] as const)
    for (const reference of references[environment] ?? []) {
      // This is a registry of existing SQL IDs, not payment initialisation.
      // Historical review/manual stubs can contain ':' and must remain intact.
      if (typeof reference !== "string" || !reference) throw new Error("Invalid reference source.");
      byHash.set(`${environment}:${sha256(reference)}`, reference);
    }
  for (const row of snapshots) {
    try {
      if (seen.has(row.key) || row.unstable || row.expiresAt !== null || row.type !== "string")
        throw new Error("duplicate-unstable-expiring-or-invalid-receipt");
      seen.add(row.key);
      const match = /^smelt:(order-confirmation|owner-order):v1:([a-f0-9]{64})$/.exec(row.key);
      if (!match) throw new Error("unknown-order-notification-source");
      const environment = ownership[row.key];
      if (!["live", "test"].includes(environment))
        throw new Error("notification-ownership-needs-explicit-resolution");
      const raw = typeof row.logical === "string" ? JSON.parse(row.logical) : row.logical;
      if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw new Error("invalid-receipt-object");
      const payload = raw as Record<string, unknown>;
      if (!["accepted", "pending"].includes(String(payload.status)))
        throw new Error("unknown-receipt-state");
      const id = `${match[1]}/${match[2]}`;
      const old = baseline?.records.find(
        (record) => record.environment === environment && record.id === id,
      );
      let firstAttemptAt: string | null = null;
      if (payload.startedAt !== undefined) {
        if (!Number.isSafeInteger(payload.startedAt) || Number(payload.startedAt) <= 0)
          throw new Error("invalid-original-attempt-time");
        firstAttemptAt = new Date(Number(payload.startedAt)).toISOString();
      }
      let message: OrderNotificationMessage | null = null,
        providerId: string | null = null;
      if (payload.status === "accepted") {
        if (typeof payload.id !== "string" || !payload.id)
          throw new Error("accepted-receipt-missing-provider-id");
        providerId = payload.id;
        // Source acceptance normally drops startedAt; preserve any earlier
        // captured first-attempt evidence instead of restarting/discarding it.
        firstAttemptAt ??= old?.firstAttemptAt ?? null;
      } else {
        const frozen = payload.message as OrderNotificationMessage | undefined;
        if (
          !firstAttemptAt ||
          !frozen ||
          ["from", "to", "subject", "text", "html"].some(
            (key) =>
              typeof frozen[key as keyof OrderNotificationMessage] !== "string" ||
              !frozen[key as keyof OrderNotificationMessage],
          )
        )
          throw new Error("pending-receipt-missing-frozen-message");
        message = frozen;
      }
      const record: NotificationImport = {
        environment,
        id,
        audience: match[1] === "order-confirmation" ? "customer" : "owner",
        sourceKey: row.key,
        orderReference: byHash.get(`${environment}:${match[2]}`) ?? old?.orderReference ?? null,
        state: payload.status === "accepted" ? "accepted" : "manual_review",
        providerId,
        message,
        firstAttemptAt,
        deadlineAt: firstAttemptAt
          ? new Date(Date.parse(firstAttemptAt) + ORDER_NOTIFICATION_RETRY_WINDOW).toISOString()
          : null,
        acceptedAt: payload.acceptedAt === undefined ? null : date(payload.acceptedAt),
        reason: payload.status === "pending" ? "imported-pending-needs-review" : null,
        sourcePayload: payload,
      };
      if (old) {
        if (old.state === "accepted" && canonical(old) !== canonical(record))
          throw new Error("accepted-receipt-changed-needs-review");
        if (
          old.state === "manual_review" &&
          record.state === "manual_review" &&
          (old.firstAttemptAt !== record.firstAttemptAt ||
            canonical(old.message) !== canonical(record.message))
        )
          throw new Error("original-pending-message-or-window-changed");
      }
      plan.records.push(record);
    } catch (error) {
      plan.rejected.push({
        source: row.key,
        reason: error instanceof Error ? error.message : "invalid-receipt",
      });
    }
  }
  if (baseline) {
    if (baseline.rejected.length) throw new Error("Invalid baseline.");
    const current = new Set(plan.records.map(identity));
    for (const old of baseline.records)
      if (!current.has(identity(old)))
        plan.rejected.push({
          source: old.sourceKey,
          reason: "receipt-removal-or-ownership-change-needs-review",
        });
  }
  plan.records.sort((a, b) => identity(a).localeCompare(identity(b)));
  plan.digest = sha256(canonical({ ...plan, digest: undefined }));
  return plan;
}
