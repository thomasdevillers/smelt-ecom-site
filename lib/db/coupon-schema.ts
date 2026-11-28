import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  boolean,
} from "drizzle-orm/pg-core";
import { environments } from "./schema";
import type { Coupon } from "../coupons";
export const coupons = pgTable(
  "coupons",
  {
    environment: text("environment")
      .notNull()
      .references(() => environments.id),
    id: text("id").notNull(),
    code: text("code").notNull(),
    amountMinor: integer("amount_minor").notNull(),
    minHats: integer("min_hats"),
    maxUses: integer("max_uses").notNull(),
    redeemed: integer("redeemed").notNull(),
    held: integer("held").notNull(),
    uses: integer("uses").notNull(),
    active: boolean("active").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    details: jsonb("details").$type<Coupon>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.id] }),
    uniqueIndex("coupon_code").on(t.environment, t.code),
    check("coupon_id", sql`${t.id} ~ '^[a-f0-9]{64}$'`),
    check(
      "coupon_code_shape",
      sql`${t.code} ~ '^[A-Z0-9][A-Z0-9_-]{2,39}$' and ${t.code} not like 'SMELT-%'`,
    ),
    check(
      "coupon_amount",
      sql`${t.amountMinor} > 0 and ${t.amountMinor} <= 10000000 and ${t.amountMinor} % 100 = 0`,
    ),
    check("coupon_minimum", sql`${t.minHats} is null or ${t.minHats} between 0 and 198`),
    check(
      "coupon_counters",
      sql`${t.maxUses} between 1 and 1000000 and ${t.held} >= 0 and ${t.redeemed} >= 0 and ${t.uses} >= 0 and ${t.uses} <= ${t.redeemed} and ${t.held} + ${t.redeemed} <= ${t.maxUses}`,
    ),
  ],
);
export const couponReservations = pgTable(
  "coupon_reservations",
  {
    environment: text("environment").notNull(),
    referenceHash: text("reference_hash").notNull(),
    reference: text("reference"),
    couponId: text("coupon_id").notNull(),
    email: text("email").notNull(),
    amountMinor: integer("amount_minor").notNull(),
    state: text("state", { enum: ["held", "paid", "released"] }).notNull(),
    reservedAt: timestamp("reserved_at", { withTimezone: true, mode: "string" }),
    paidAt: timestamp("paid_at", { withTimezone: true, mode: "string" }),
    releasedAt: timestamp("released_at", { withTimezone: true, mode: "string" }),
    sourcePayload: jsonb("source_payload").$type<Record<string, unknown>>(),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.referenceHash] }),
    foreignKey({
      columns: [t.environment, t.couponId],
      foreignColumns: [coupons.environment, coupons.id],
    }),
    index("coupon_reservation_state").on(t.environment, t.couponId, t.state),
    check("coupon_reservation_hash", sql`${t.referenceHash} ~ '^[a-f0-9]{64}$'`),
    check("coupon_reservation_state", sql`${t.state} in ('held','paid','released')`),
    check(
      "coupon_reservation_amount",
      sql`${t.amountMinor} > 0 and ${t.amountMinor} <= 10000000 and ${t.amountMinor} % 100 = 0`,
    ),
  ],
);
export const couponCustomers = pgTable(
  "coupon_customers",
  {
    environment: text("environment").notNull(),
    couponId: text("coupon_id").notNull(),
    email: text("email").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.environment, t.couponId, t.email] }),
    foreignKey({
      columns: [t.environment, t.couponId],
      foreignColumns: [coupons.environment, coupons.id],
    }),
  ],
);
