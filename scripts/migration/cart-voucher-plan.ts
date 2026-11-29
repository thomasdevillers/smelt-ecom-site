import type * as s from "../../lib/db/schema";
import type { CartCampaign, Receipt } from "../../lib/cartEmailSequence";
import type { StoredReward, VoucherRecord } from "../../lib/vouchers";
import { cartGeneration, cartIdempotencyKey, cartReceiptId } from "../../lib/cartVoucherIds";
import { sha256, type Snapshot } from "./baseline";
import { canonical } from "./review-custom-plan";
export type CartVoucherImport = {
  environment: "live" | "test";
  bodies: (typeof s.voucherBodies.$inferSelect)[];
  reservations: (typeof s.voucherReservations.$inferSelect)[];
  rewards: (typeof s.voucherRewards.$inferSelect)[];
  rewardDue: (typeof s.voucherRewardDue.$inferSelect)[];
  campaigns: (typeof s.cartCampaigns.$inferSelect)[];
  links: (typeof s.cartLinks.$inferSelect)[];
  suppressions: (typeof s.cartSuppressions.$inferSelect)[];
  receipts: (typeof s.cartEmailReceipts.$inferSelect)[];
  bindings: (typeof s.cartReceiptBindings.$inferSelect)[];
};
export type CartVoucherPlan = {
  version: 1;
  archiveChecksum: string;
  baselineDigest: string | null;
  records: CartVoucherImport[];
  ignoredOperationalKeys: number;
  rejected: { source: string; reason: string }[];
  digest: string;
};
const date = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9-]{36}$/i.test(v);
const hash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const email = (v: unknown): v is string =>
  typeof v === "string" && v === v.trim().toLowerCase() && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const stored = (v: unknown): unknown =>
  typeof v === "string" && /^[{["]/.test(v) ? JSON.parse(v) : v;
const empty = (environment: "live" | "test"): CartVoucherImport => ({
  environment,
  bodies: [],
  reservations: [],
  rewards: [],
  rewardDue: [],
  campaigns: [],
  links: [],
  suppressions: [],
  receipts: [],
  bindings: [],
});
export function planCartVouchers(
  snapshots: Snapshot[],
  archiveChecksum: string,
  baseline?: CartVoucherPlan,
): CartVoucherPlan {
  const plan: CartVoucherPlan = {
    version: 1,
    archiveChecksum,
    baselineDigest: baseline?.digest ?? null,
    records: [],
    ignoredOperationalKeys: 0,
    rejected: [],
    digest: "",
  };
  const groups = new Map<"live" | "test", CartVoucherImport>(),
    seen = new Set<string>(),
    pointers: {
      row: Snapshot;
      environment: "live" | "test";
      referenceHash: string;
      voucherId: string;
    }[] = [],
    receipts: {
      row: Snapshot;
      environment: "live" | "test";
      campaignId: string;
      step: number;
      payload: Receipt;
    }[] = [];
  for (const row of snapshots) {
    try {
      if (seen.has(row.key) || row.unstable || !date(row.observedAt))
        throw Error("duplicate-or-unstable-cart-voucher-source");
      seen.add(row.key);
      const scope = /^smelt:(vouchers|cart-email):v1:(live|test):(.+)$/.exec(row.key);
      if (!scope) throw Error("unknown-cart-voucher-namespace");
      const environment = scope[2] as "live" | "test",
        family = scope[1],
        suffix = scope[3],
        group = groups.get(environment) ?? empty(environment);
      groups.set(environment, group);
      if (family === "cart-email" && suffix === "lock") {
        if (row.type !== "string" || !date(row.expiresAt))
          throw Error("invalid-cart-operational-lock");
        plan.ignoredOperationalKeys++;
        continue;
      }
      if (family === "vouchers" && suffix === "reward-queue") {
        if (row.type !== "zset" || row.expiresAt !== null || !Array.isArray(row.logical))
          throw Error("invalid-voucher-reward-queue");
        // The actual source has no outstanding reward jobs. A newly discovered
        // historical reward cannot become an automatic new send during import.
        if (row.logical.length) throw Error("outstanding-voucher-reward-needs-explicit-review");
        continue;
      }
      if (row.type !== "string") throw Error("invalid-cart-voucher-source-type");
      const payload = stored(row.logical);
      const expires =
        row.expiresAt === null
          ? null
          : date(row.expiresAt)
            ? new Date(row.expiresAt).toISOString()
            : undefined;
      if (expires === undefined || (expires && Date.parse(expires) <= Date.parse(row.observedAt)))
        throw Error("invalid-cart-voucher-physical-expiry");
      if (family === "vouchers") {
        const body = /^code:([a-f0-9]{64})$/.exec(suffix),
          reservation = /^reservation:([a-f0-9]{64})$/.exec(suffix),
          reward = /^reward:(.+)$/.exec(suffix);
        if (body) {
          const v = payload as VoucherRecord;
          if (
            !expires ||
            !v ||
            typeof v !== "object" ||
            !["review", "abandoned_cart"].includes(v.source) ||
            typeof v.sourceId !== "string" ||
            !v.sourceId ||
            !email(v.email) ||
            v.amount !== 50 ||
            !date(v.issuedAt) ||
            !date(v.expiresAt) ||
            (v.heldBy !== null && (typeof v.heldBy !== "string" || !v.heldBy)) ||
            (v.heldAt !== null && !date(v.heldAt)) ||
            (v.redeemedBy !== null && (typeof v.redeemedBy !== "string" || !v.redeemedBy)) ||
            (v.redeemedAt !== null && !date(v.redeemedAt)) ||
            Boolean(v.redeemedBy) !== Boolean(v.redeemedAt)
          )
            throw Error("invalid-voucher-body");
          group.bodies.push({
            environment,
            id: body[1],
            amountMinor: 5000,
            payload: v,
            physicalExpiresAt: expires,
          });
        } else if (reservation) {
          if (!expires || !hash(payload)) throw Error("invalid-voucher-reservation-pointer");
          pointers.push({ row, environment, referenceHash: reservation[1], voucherId: payload });
        } else if (reward) {
          const v = payload as StoredReward;
          if (
            !v ||
            typeof v !== "object" ||
            v.reviewId !== reward[1] ||
            !email(v.email) ||
            v.amount !== 50 ||
            typeof v.code !== "string" ||
            !/^SMELT-[A-Z0-9_-]{12}$/.test(v.code) ||
            !date(v.createdAt) ||
            !date(v.expiresAt)
          )
            throw Error("invalid-stored-voucher-reward");
          group.rewards.push({
            environment,
            reviewId: reward[1],
            payload: v,
            physicalExpiresAt: expires,
          });
        } else throw Error("unknown-voucher-source");
      } else {
        const campaign = /^campaign:([a-f0-9-]{36})$/i.exec(suffix),
          receipt = /^receipt:([a-f0-9-]{36}):([012])$/i.exec(suffix),
          link = /^(recovery|unsubscribe):([a-f0-9]{64})$/.exec(suffix),
          suppression = /^suppressed:([a-f0-9]{64})$/.exec(suffix);
        if (campaign) {
          const v = payload as CartCampaign;
          if (
            !expires ||
            !v ||
            typeof v !== "object" ||
            v.id !== campaign[1] ||
            !email(v.email) ||
            typeof v.name !== "string" ||
            !v.cart ||
            !integer(v.cart.green) ||
            !integer(v.cart.cream) ||
            v.cart.green + v.cart.cream <= 0 ||
            typeof v.leadVersion !== "string" ||
            !v.leadVersion ||
            !integer(v.createdAt) ||
            !integer(v.updatedAt) ||
            v.updatedAt < v.createdAt ||
            !integer(v.nextDue) ||
            ![0, 1, 2].includes(v.nextStep) ||
            ![
              "active",
              "completed",
              "paid",
              "unsubscribed",
              "consent_withdrawn",
              "manual",
            ].includes(v.status) ||
            !/^[A-Za-z0-9_-]{43}$/.test(v.recoveryToken) ||
            !/^[A-Za-z0-9_-]{43}$/.test(v.unsubscribeToken) ||
            !v.voucher ||
            v.voucher.amount !== 50 ||
            !/^SMELT-[A-Z0-9_-]{12}$/.test(v.voucher.code) ||
            !date(v.voucher.expiresAt)
          )
            throw Error("invalid-cart-campaign");
          group.campaigns.push({
            environment,
            id: v.id,
            generation: cartGeneration(environment, v.id, v.createdAt),
            payload: v,
            expiresAt: expires,
          });
        } else if (receipt) {
          const v = payload as Receipt;
          if (
            !expires ||
            !v ||
            typeof v !== "object" ||
            (v.status === "accepted"
              ? typeof v.id !== "string" || !v.id || !date(v.acceptedAt)
              : v.status === "pending"
                ? !integer(v.startedAt) ||
                  !v.message ||
                  !["from", "to", "subject", "text", "html"].every(
                    (k) =>
                      typeof v.message[k as keyof typeof v.message] === "string" &&
                      v.message[k as keyof typeof v.message],
                  ) ||
                  (v.failedAttempts !== undefined && !integer(v.failedAttempts))
                : v.status !== "manual" || typeof v.reason !== "string" || !date(v.at))
          )
            throw Error("invalid-cart-email-receipt");
          receipts.push({
            row,
            environment,
            campaignId: receipt[1],
            step: Number(receipt[2]),
            payload: v,
          });
        } else if (link) {
          const v = payload as string | { email: string; id: string };
          if (
            !expires ||
            (link[1] === "recovery"
              ? !uuid(v)
              : !v || typeof v !== "object" || !uuid(v.id) || !email(v.email))
          )
            throw Error("invalid-cart-link");
          group.links.push({
            environment,
            kind: link[1] as "recovery" | "unsubscribe",
            tokenDigest: link[2],
            payload: v,
            expiresAt: expires,
          });
        } else if (suppression) {
          const v = payload as { at: string; source: string };
          if (
            expires !== null ||
            !v ||
            typeof v !== "object" ||
            !date(v.at) ||
            typeof v.source !== "string" ||
            !v.source
          )
            throw Error("invalid-cart-suppression");
          group.suppressions.push({ environment, emailHash: suppression[1], payload: v });
        } else throw Error("unknown-cart-email-source");
      }
    } catch (error) {
      plan.rejected.push({
        source: row.key,
        reason: error instanceof Error ? error.message : "invalid-cart-voucher-source",
      });
    }
  }
  for (const group of groups.values()) {
    const byReference = new Map<string, typeof s.voucherReservations.$inferSelect>();
    for (const body of group.bodies) {
      const v = body.payload,
        reference = v.redeemedBy || v.heldBy;
      if (!reference) continue;
      const referenceHash = sha256(reference),
        prior = byReference.get(referenceHash);
      if (prior && prior.voucherId !== body.id) {
        plan.rejected.push({ source: body.id, reason: "voucher-reference-used-by-multiple-codes" });
        continue;
      }
      byReference.set(referenceHash, {
        environment: group.environment,
        referenceHash,
        reference,
        voucherId: body.id,
        state: v.redeemedAt ? "paid" : "held",
        amountMinor: 5000,
        reservedAt: v.heldAt,
        paidAt: v.redeemedAt,
        releasedAt: null,
        sourceExpiresAt: null,
        sourceValue: null,
      });
    }
    for (const pointer of pointers.filter((p) => p.environment === group.environment)) {
      const old = byReference.get(pointer.referenceHash);
      if (old && old.voucherId !== pointer.voucherId) {
        plan.rejected.push({
          source: pointer.row.key,
          reason: "voucher-pointer-body-reference-mismatch",
        });
        continue;
      }
      byReference.set(pointer.referenceHash, {
        ...(old ?? {
          environment: group.environment,
          referenceHash: pointer.referenceHash,
          reference: null,
          voucherId: pointer.voucherId,
          state: "unknown" as const,
          amountMinor: null,
          reservedAt: null,
          paidAt: null,
          releasedAt: null,
        }),
        sourceExpiresAt: pointer.row.expiresAt,
        sourceValue: pointer.voucherId,
      });
    }
    group.reservations = [...byReference.values()];
    for (const raw of receipts.filter((r) => r.environment === group.environment)) {
      const campaign =
        group.campaigns.find((c) => c.id === raw.campaignId) ??
        baseline?.records
          .find((r) => r.environment === group.environment)
          ?.campaigns.find((c) => c.id === raw.campaignId);
      const sourceTime =
        raw.payload.status === "accepted"
          ? Date.parse(raw.payload.acceptedAt)
          : raw.payload.status === "pending"
            ? raw.payload.startedAt
            : Date.parse(raw.payload.at);
      const generation =
        campaign && sourceTime >= campaign.payload.createdAt
          ? campaign.generation
          : sha256(
              `legacy-cart-receipt/${group.environment}/${raw.campaignId}/${raw.step}/${canonical(raw.payload)}`,
            );
      const id = cartReceiptId(group.environment, generation, raw.step),
        old = baseline?.records
          .find((r) => r.environment === group.environment)
          ?.receipts.find((r) => r.id === id),
        v = raw.payload,
        firstAttemptAt =
          v.status === "pending"
            ? new Date(v.startedAt).toISOString()
            : (old?.firstAttemptAt ?? null);
      group.receipts.push({
        environment: group.environment,
        id,
        campaignId: raw.campaignId,
        generation,
        step: raw.step,
        idempotencyKey: cartIdempotencyKey(raw.campaignId, raw.step),
        payload: v,
        message: v.status === "pending" ? v.message : (old?.message ?? null),
        state: v.status === "accepted" ? "accepted" : "manual_review",
        providerId: v.status === "accepted" ? v.id : null,
        firstAttemptAt,
        deadlineAt: firstAttemptAt
          ? new Date(Date.parse(firstAttemptAt) + 23 * 3600000).toISOString()
          : null,
        availableAt: null,
        physicalExpiresAt: raw.row.expiresAt!,
        attempts: 0,
        leaseToken: null,
        leaseUntil: null,
        reason:
          v.status === "pending"
            ? "imported_ambiguous_delivery"
            : v.status === "manual"
              ? v.reason
              : null,
      });
      if (campaign)
        group.bindings.push({
          environment: group.environment,
          generation: campaign.generation,
          step: raw.step,
          receiptId: id,
        });
    }
    for (const campaign of group.campaigns) {
      const body = group.bodies.find((v) => v.id === sha256(campaign.payload.voucher.code));
      if (
        body
          ? body.payload.source !== "abandoned_cart" ||
            body.payload.sourceId !== campaign.id ||
            body.payload.email !== campaign.payload.email ||
            body.payload.amount !== campaign.payload.voucher.amount ||
            Date.parse(body.payload.expiresAt) !== Date.parse(campaign.payload.voucher.expiresAt)
          : Date.parse(campaign.payload.voucher.expiresAt) >
            Math.max(...snapshots.map((r) => Date.parse(r.observedAt)))
      )
        plan.rejected.push({
          source: campaign.id,
          reason: "active-campaign-voucher-body-mismatch",
        });
    }
    for (const link of group.links.filter((l) => l.kind === "recovery")) {
      const campaign = group.campaigns.find((c) => c.id === link.payload);
      if (!campaign || sha256(campaign.payload.recoveryToken) !== link.tokenDigest)
        plan.rejected.push({ source: link.tokenDigest, reason: "recovery-link-campaign-mismatch" });
    }
  }
  const sort = <T>(rows: T[], identify: (row: T) => string) =>
    rows.sort((a, b) => identify(a).localeCompare(identify(b)));
  plan.records = [...groups.values()].sort((a, b) => a.environment.localeCompare(b.environment));
  for (const row of plan.records) {
    sort(row.bodies, (r) => r.id);
    sort(row.reservations, (r) => r.referenceHash);
    sort(row.rewards, (r) => r.reviewId);
    sort(row.rewardDue, (r) => r.reviewId);
    sort(row.campaigns, (r) => r.id);
    sort(row.links, (r) => `${r.kind}:${r.tokenDigest}`);
    sort(row.suppressions, (r) => r.emailHash);
    sort(row.receipts, (r) => r.id);
    sort(row.bindings, (r) => `${r.generation}:${r.step}`);
  }
  // This first financial import deliberately requires an unchanged reviewed
  // baseline. Drift/expiry reconciliation must be reviewed, never a balance reset.
  if (baseline && canonical(plan.records) !== canonical(baseline.records))
    plan.rejected.push({
      source: "cart-voucher-baseline",
      reason: "financial-source-drift-requires-explicit-review",
    });
  plan.digest = sha256(canonical({ ...plan, digest: undefined }));
  return plan;
}
