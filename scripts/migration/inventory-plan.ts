import type * as s from "../../lib/db/schema";
import type { InventoryScope, PurchaseAllocation } from "../../lib/inventory/allocationTypes";
import {
  LEGACY_PREORDER_BATCH,
  PREORDER_BATCH,
  PREVIOUS_PREORDER_BATCH,
  REVIEWED_PREORDER_BATCHES,
} from "../../lib/inventory/preorders";
import { sha256, type Snapshot } from "./baseline";
import { canonical } from "./review-custom-plan";
export type InventoryImport = {
  environment: InventoryScope;
  balances: (typeof s.inventoryBalances.$inferSelect)[];
  batches: (typeof s.preorderBatches.$inferSelect)[];
  allocations: (typeof s.purchaseAllocations.$inferSelect)[];
  legacy: (typeof s.legacyStockReservations.$inferSelect)[];
  markers: (typeof s.inventorySourceMarkers.$inferSelect)[];
};
export type InventoryPlan = {
  version: 1;
  archiveChecksum: string;
  baselineDigest: string | null;
  records: InventoryImport[];
  rejected: { source: string; reason: string }[];
  digest: string;
};
const int = (value: unknown, max = 1000000): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
const date = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
const parse = (v: unknown): unknown =>
  typeof v === "string" && /^[{["]/.test(v) ? JSON.parse(v) : v;
function pairs(row: Snapshot, type: "hash" | "set" | "zset") {
  if (row.type !== type || !Array.isArray(row.logical)) throw Error("invalid-stock-collection");
  const result = new Map<string, unknown>();
  for (const pair of row.logical) {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      typeof pair[0] !== "string" ||
      !pair[0] ||
      result.has(pair[0])
    )
      throw Error("invalid-stock-collection-entry");
    result.set(pair[0], pair[1]);
  }
  return result;
}
function balance(row: Snapshot) {
  const values = pairs(row, "hash");
  if (
    values.size !== 2 ||
    !int(Number(values.get("green"))) ||
    !int(Number(values.get("cream"))) ||
    !values.has("green") ||
    !values.has("cream")
  )
    throw Error("invalid-stock-balances");
  return { green: Number(values.get("green")), cream: Number(values.get("cream")) };
}
export function planInventory(
  snapshots: Snapshot[],
  archiveChecksum: string,
  baseline?: InventoryPlan,
): InventoryPlan {
  const plan: InventoryPlan = {
    version: 1,
    archiveChecksum,
    baselineDigest: baseline?.digest ?? null,
    records: [],
    rejected: [],
    digest: "",
  };
  const groups = new Map<InventoryScope, InventoryImport>(),
    seen = new Set<string>(),
    receipts = new Map<string, unknown>(),
    expiries = new Map<string, string>();
  for (const row of snapshots) {
    try {
      if (seen.has(row.key) || row.unstable || row.expiresAt !== null)
        throw Error("duplicate-unstable-or-expiring-inventory-source");
      seen.add(row.key);
      const match = /^smelt:(inventory|preorders):v1:(live|test|local-preorder-test):(.+)$/.exec(
        row.key,
      );
      if (!match) throw Error("unknown-inventory-namespace");
      const environment = match[2] as InventoryScope,
        suffix = match[3],
        group = groups.get(environment) ?? {
          environment,
          balances: [],
          batches: [],
          allocations: [],
          legacy: [],
          markers: [],
        };
      groups.set(environment, group);
      if (match[1] === "inventory") {
        if (suffix === "available") group.balances.push({ environment, ...balance(row) });
        else if (suffix === "committed") {
          for (const [reference, value] of pairs(row, "set")) {
            if (value !== true) throw Error("invalid-legacy-stock-commit");
            group.legacy.push({
              environment,
              reference,
              state: "paid",
              green: null,
              cream: null,
              sourceValue: null,
              dueAt: null,
            });
          }
        } else if (suffix === "reservations") {
          for (const [reference, raw] of pairs(row, "hash")) {
            if (typeof raw !== "string" || !/^\d+:\d+$/.test(raw))
              throw Error("invalid-legacy-stock-hold");
            const [green, cream] = raw.split(":").map(Number);
            if (!int(green, 99) || !int(cream, 99) || green + cream === 0)
              throw Error("invalid-legacy-stock-hold-quantity");
            group.legacy.push({
              environment,
              reference,
              state: "held",
              green,
              cream,
              sourceValue: raw,
              dueAt: null,
            });
          }
        } else if (suffix === "expiries") {
          for (const [reference, raw] of pairs(row, "zset")) {
            const score = Number(raw);
            if (!int(score, Number.MAX_SAFE_INTEGER) || !Number.isFinite(new Date(score).getTime()))
              throw Error("invalid-legacy-stock-due");
            expiries.set(`${environment}/${reference}`, new Date(score).toISOString());
          }
        } else if (/^correction(?::.+)?$/.test(suffix)) {
          const value = parse(row.logical);
          if (row.type !== "string" || !value || typeof value !== "object" || Array.isArray(value))
            throw Error("invalid-inventory-correction-marker");
          group.markers.push({ environment, sourceKey: row.key, payload: value, expiresAt: null });
        } else throw Error("unknown-inventory-source");
      } else if (/^capacity:(.+)$/.test(suffix)) {
        const batch = suffix.slice("capacity:".length);
        if (!(REVIEWED_PREORDER_BATCHES as readonly string[]).includes(batch))
          throw Error("unreviewed-preorder-batch");
        group.batches.push({ environment, batch, ...balance(row), received: null });
      } else if (/^received:(.+)$/.test(suffix)) {
        const batch = suffix.slice("received:".length);
        if (
          !(REVIEWED_PREORDER_BATCHES as readonly string[]).includes(batch) ||
          row.type !== "string" ||
          row.logical === null
        )
          throw Error("invalid-received-batch-marker");
        receipts.set(`${environment}/${batch}`, parse(row.logical));
      } else if (suffix === "orders") {
        for (const [reference, raw] of pairs(row, "hash")) {
          const v = parse(raw) as PurchaseAllocation;
          if (
            !v ||
            typeof v !== "object" ||
            !int(v.green, 99) ||
            !int(v.cream, 99) ||
            v.green + v.cream === 0 ||
            (v.preorderGreen !== undefined && !int(v.preorderGreen, v.green)) ||
            (v.preorderCream !== undefined && !int(v.preorderCream, v.cream)) ||
            !["held", "paid", "released", "expired"].includes(v.status) ||
            !date(v.createdAt) ||
            (v.batch !== undefined &&
              !(REVIEWED_PREORDER_BATCHES as readonly string[]).includes(v.batch)) ||
            (v.preorderOnly !== undefined && typeof v.preorderOnly !== "boolean") ||
            (v.originalPreorderGreen !== undefined && !int(v.originalPreorderGreen, v.green)) ||
            (v.originalPreorderCream !== undefined && !int(v.originalPreorderCream, v.cream)) ||
            (v.releasedAt !== undefined && !date(v.releasedAt))
          )
            throw Error("invalid-purchase-allocation");
          group.allocations.push({ environment, reference, payload: v });
        }
      } else throw Error("unknown-preorder-source");
    } catch (error) {
      plan.rejected.push({
        source: row.key,
        reason: error instanceof Error ? error.message : "invalid-inventory-source",
      });
    }
  }
  for (const group of groups.values()) {
    if (
      group.balances.length !== 1 ||
      !group.batches.some((row) => row.batch === LEGACY_PREORDER_BATCH) ||
      !group.batches.some((row) => [PREORDER_BATCH, PREVIOUS_PREORDER_BATCH].includes(row.batch))
    )
      plan.rejected.push({
        source: group.environment,
        reason: "inventory-balance-or-batch-missing-never-seed",
      });
    const refs = new Set<string>();
    for (const row of group.legacy) {
      if (refs.has(row.reference))
        plan.rejected.push({
          source: group.environment,
          reason: "legacy-stock-held-and-paid-conflict",
        });
      refs.add(row.reference);
      row.dueAt = expiries.get(`${group.environment}/${row.reference}`) ?? null;
      expiries.delete(`${group.environment}/${row.reference}`);
      if (row.state === "held" && !row.dueAt)
        plan.rejected.push({ source: group.environment, reason: "legacy-stock-hold-without-due" });
    }
    for (const row of group.batches) {
      row.received = receipts.get(`${group.environment}/${row.batch}`) ?? null;
      receipts.delete(`${group.environment}/${row.batch}`);
    }
    for (const row of group.allocations)
      if (
        !group.batches.some((batch) => batch.batch === (row.payload.batch ?? LEGACY_PREORDER_BATCH))
      )
        plan.rejected.push({ source: group.environment, reason: "allocation-batch-missing" });
    group.batches.sort((a, b) => a.batch.localeCompare(b.batch));
    group.allocations.sort((a, b) => a.reference.localeCompare(b.reference));
    group.legacy.sort((a, b) => a.reference.localeCompare(b.reference));
    group.markers.sort((a, b) => a.sourceKey.localeCompare(b.sourceKey));
  }
  if (receipts.size || expiries.size)
    plan.rejected.push({ source: "inventory", reason: "orphan-receipt-or-expiry-evidence" });
  plan.records = [...groups.values()].sort((a, b) => a.environment.localeCompare(b.environment));
  if (baseline && canonical(plan.records) !== canonical(baseline.records))
    plan.rejected.push({
      source: "inventory-baseline",
      reason: "financial-source-drift-needs-review",
    });
  plan.digest = sha256(canonical({ ...plan, digest: undefined }));
  return plan;
}
