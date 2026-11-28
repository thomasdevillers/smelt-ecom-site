import { sha256, type Snapshot } from "./baseline";
import { canonical } from "./review-custom-plan";
import type { Coupon } from "../../lib/coupons";
export interface CouponImport {
  environment: "live" | "test";
  coupons: { id: string; payload: Coupon }[];
  reservations: {
    referenceHash: string;
    payload: {
      id: string;
      amount: number;
      email: string;
      status: "held" | "paid" | "released";
    } & Record<string, unknown>;
  }[];
  customers: { couponId: string; emails: string[] }[];
}
export interface CouponPlan {
  version: 1;
  archiveChecksum: string;
  baselineDigest: string | null;
  records: CouponImport[];
  rejected: { source: string; reason: string }[];
  digest: string;
}
const integer = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const email = (value: unknown): value is string =>
  typeof value === "string" &&
  value === value.trim().toLowerCase() &&
  value.length <= 254 &&
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const parse = (value: unknown): unknown => (typeof value === "string" ? JSON.parse(value) : value);
function members(row: Snapshot, valid: (value: unknown) => boolean) {
  if (row.type !== "set" || !Array.isArray(row.logical)) throw new Error("invalid-coupon-set");
  const values = (row.logical as unknown[]).map((pair) => {
    if (!Array.isArray(pair) || pair.length !== 2 || pair[1] !== true || !valid(pair[0]))
      throw new Error("invalid-coupon-set-member");
    return pair[0] as string;
  });
  if (new Set(values).size !== values.length) throw new Error("duplicate-coupon-set-member");
  return values.sort();
}
export function planCoupons(
  snapshots: Snapshot[],
  archiveChecksum: string,
  baseline?: CouponPlan,
): CouponPlan {
  if (baseline?.rejected.length) throw new Error("Invalid coupon baseline.");
  const plan: CouponPlan = {
    version: 1,
    archiveChecksum,
    baselineDigest: baseline?.digest ?? null,
    records: [],
    rejected: [],
    digest: "",
  };
  const seen = new Set<string>(),
    index = new Map<string, Set<string>>(),
    groups = new Map<string, CouponImport>();
  for (const row of snapshots) {
    try {
      if (seen.has(row.key) || row.unstable || row.expiresAt !== null)
        throw new Error("duplicate-unstable-or-expiring-coupon-source");
      seen.add(row.key);
      const match =
        /^smelt:coupons:v1:(live|test):(index|code:([a-f0-9]{64})(:customers)?|reservation:([a-f0-9]{64}))$/.exec(
          row.key,
        );
      if (!match) throw new Error("unknown-coupon-namespace");
      const environment = match[1] as "live" | "test",
        group = groups.get(environment) ?? {
          environment,
          coupons: [],
          reservations: [],
          customers: [],
        };
      if (match[2] === "index") {
        index.set(
          environment,
          new Set(
            members(row, (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)),
          ),
        );
      } else if (match[4]) {
        group.customers.push({ couponId: match[3], emails: members(row, email) });
      } else {
        if (row.type !== "string") throw new Error("invalid-coupon-record-type");
        const value = parse(row.logical);
        if (!value || typeof value !== "object" || Array.isArray(value))
          throw new Error("invalid-coupon-record");
        if (match[3]) {
          const coupon = value as Coupon;
          if (
            typeof coupon.code !== "string" ||
            !/^[A-Z0-9][A-Z0-9_-]{2,39}$/.test(coupon.code) ||
            coupon.code.startsWith("SMELT-") ||
            sha256(coupon.code) !== match[3] ||
            !integer(coupon.amount, 1, 100000) ||
            !integer(coupon.maxUses, 1, 1000000) ||
            ![coupon.held, coupon.redeemed, coupon.uses].every((value) =>
              integer(value, 0, 1000000),
            ) ||
            coupon.held + coupon.redeemed > coupon.maxUses ||
            coupon.uses > coupon.redeemed ||
            (coupon.minHats !== undefined && !integer(coupon.minHats, 0, 198)) ||
            typeof coupon.active !== "boolean" ||
            typeof coupon.createdAt !== "string" ||
            !Number.isFinite(Date.parse(coupon.createdAt))
          )
            throw new Error("invalid-coupon-financial-state");
          group.coupons.push({ id: match[3], payload: coupon });
        } else {
          const reservation = value as CouponImport["reservations"][number]["payload"];
          if (
            typeof reservation.id !== "string" ||
            !/^[a-f0-9]{64}$/.test(reservation.id) ||
            !integer(reservation.amount, 1, 100000) ||
            !email(reservation.email) ||
            !["held", "paid", "released"].includes(reservation.status)
          )
            throw new Error("invalid-coupon-reservation");
          group.reservations.push({ referenceHash: match[5], payload: reservation });
        }
      }
      groups.set(environment, group);
    } catch (error) {
      plan.rejected.push({
        source: row.key,
        reason: error instanceof Error ? error.message : "invalid-coupon-source",
      });
    }
  }
  for (const group of groups.values()) {
    const source = `smelt:coupons:v1:${group.environment}`;
    const ids = new Set(group.coupons.map((row) => row.id)),
      indexed = index.get(group.environment) ?? new Set<string>();
    if (ids.size !== indexed.size || [...ids].some((id) => !indexed.has(id)))
      plan.rejected.push({ source, reason: "coupon-index-does-not-match-code-registry" });
    if (
      group.customers.some((row) => !ids.has(row.couponId)) ||
      group.reservations.some((row) => !ids.has(row.payload.id))
    )
      plan.rejected.push({ source, reason: "orphan-coupon-financial-record" });
    for (const coupon of group.coupons) {
      const rows = group.reservations.filter((row) => row.payload.id === coupon.id),
        paid = rows.filter((row) => row.payload.status === "paid");
      const customers = group.customers.find((row) => row.couponId === coupon.id)?.emails ?? [];
      const paidEmails = [...new Set(paid.map((row) => row.payload.email))].sort();
      if (
        rows.some((row) => row.payload.amount !== coupon.payload.amount) ||
        rows.filter((row) => row.payload.status === "held").length !== coupon.payload.held ||
        paid.length !== coupon.payload.redeemed ||
        customers.length !== coupon.payload.uses ||
        canonical(customers) !== canonical(paidEmails)
      )
        plan.rejected.push({
          source: `${source}:code:${coupon.id}`,
          reason: "coupon-counters-or-distinct-customers-do-not-reconcile",
        });
    }
    const old = baseline?.records.find((row) => row.environment === group.environment);
    if (old) {
      for (const coupon of old.coupons) {
        const next = group.coupons.find((row) => row.id === coupon.id)?.payload;
        if (
          !next ||
          next.code !== coupon.payload.code ||
          next.amount !== coupon.payload.amount ||
          next.createdAt !== coupon.payload.createdAt ||
          next.maxUses !== coupon.payload.maxUses ||
          next.redeemed < coupon.payload.redeemed ||
          next.uses < coupon.payload.uses
        )
          plan.rejected.push({
            source,
            reason: "coupon-identity-limit-or-redemption-history-changed",
          });
      }
      for (const reservation of old.reservations) {
        const next = group.reservations.find(
          (row) => row.referenceHash === reservation.referenceHash,
        )?.payload;
        if (
          !next ||
          next.id !== reservation.payload.id ||
          next.amount !== reservation.payload.amount ||
          next.email !== reservation.payload.email ||
          (reservation.payload.status !== "held" &&
            canonical(next) !== canonical(reservation.payload))
        )
          plan.rejected.push({ source, reason: "coupon-reservation-removal-or-terminal-rewrite" });
      }
    }
    group.coupons.sort((a, b) => a.id.localeCompare(b.id));
    group.reservations.sort((a, b) => a.referenceHash.localeCompare(b.referenceHash));
    group.customers.sort((a, b) => a.couponId.localeCompare(b.couponId));
    plan.records.push(group);
  }
  for (const old of baseline?.records ?? [])
    if (!groups.has(old.environment))
      plan.rejected.push({
        source: `smelt:coupons:v1:${old.environment}`,
        reason: "coupon-namespace-removed",
      });
  plan.records.sort((a, b) => a.environment.localeCompare(b.environment));
  plan.digest = sha256(canonical({ ...plan, digest: undefined }));
  return plan;
}
