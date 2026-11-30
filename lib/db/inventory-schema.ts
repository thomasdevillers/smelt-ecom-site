import { sql } from "drizzle-orm";
import { check, integer, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { environments } from "./schema";
import type { PurchaseAllocation } from "../inventory/allocationTypes";
const environment = () =>
  text("environment")
    .notNull()
    .references(() => environments.id);
const date = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });
export const inventoryBalances = pgTable(
  "inventory_balances",
  {
    environment: environment().primaryKey(),
    green: integer("green").notNull(),
    cream: integer("cream").notNull(),
  },
  (t) => [check("inventory_balances_nonnegative", sql`${t.green} >= 0 and ${t.cream} >= 0`)],
);
export const preorderBatches = pgTable(
  "preorder_batches",
  {
    environment: environment(),
    batch: text("batch").notNull(),
    green: integer("green").notNull(),
    cream: integer("cream").notNull(),
    received: jsonb("received").$type<unknown>(),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.batch] }),
    check("preorder_capacity_nonnegative", sql`${t.green} >= 0 and ${t.cream} >= 0`),
  ],
);
export const purchaseAllocations = pgTable(
  "purchase_allocations",
  {
    environment: environment(),
    reference: text("reference").notNull(),
    payload: jsonb("payload").$type<PurchaseAllocation>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.reference] }),
    check(
      "purchase_allocation_state",
      sql`(${t.payload}->>'status' in ('held','paid','released','expired')) is true`,
    ),
    check(
      "purchase_allocation_quantities",
      sql`(
    (${t.payload}->>'green')::integer >= 0 and (${t.payload}->>'cream')::integer >= 0 and
    coalesce((${t.payload}->>'preorderGreen')::integer, 0) between 0 and (${t.payload}->>'green')::integer and
    coalesce((${t.payload}->>'preorderCream')::integer, 0) between 0 and (${t.payload}->>'cream')::integer
  ) is true`,
    ),
  ],
);
// Retain the old stock-only protocol independently of preorder allocations.
// A historical commit set contains no quantities or timestamps to reconstruct.
export const legacyStockReservations = pgTable(
  "legacy_stock_reservations",
  {
    environment: environment(),
    reference: text("reference").notNull(),
    state: text("state", { enum: ["held", "paid", "released"] }).notNull(),
    sourceValue: text("source_value"),
    green: integer("green"),
    cream: integer("cream"),
    dueAt: date("due_at"),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.reference] }),
    check("legacy_stock_state", sql`${t.state} in ('held','paid','released')`),
    check(
      "legacy_stock_known_hold",
      sql`${t.state} <> 'held' or (${t.green} >= 0 and ${t.cream} >= 0 and ${t.sourceValue} is not null) is true`,
    ),
  ],
);
export const inventorySourceMarkers = pgTable(
  "inventory_source_markers",
  {
    environment: environment(),
    sourceKey: text("source_key").notNull(),
    payload: jsonb("payload").$type<unknown>().notNull(),
    expiresAt: date("expires_at"),
  },
  (t) => [primaryKey({ columns: [t.environment, t.sourceKey] })],
);
