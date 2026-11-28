CREATE TABLE "coupon_customers" (
	"environment" text NOT NULL,
	"coupon_id" text NOT NULL,
	"email" text NOT NULL,
	CONSTRAINT "coupon_customers_environment_coupon_id_email_pk" PRIMARY KEY("environment","coupon_id","email")
);
--> statement-breakpoint
CREATE TABLE "coupon_reservations" (
	"environment" text NOT NULL,
	"reference_hash" text NOT NULL,
	"reference" text,
	"coupon_id" text NOT NULL,
	"email" text NOT NULL,
	"amount_minor" integer NOT NULL,
	"state" text NOT NULL,
	"reserved_at" timestamp with time zone,
	"paid_at" timestamp with time zone,
	"released_at" timestamp with time zone,
	"source_payload" jsonb,
	CONSTRAINT "coupon_reservations_environment_reference_hash_pk" PRIMARY KEY("environment","reference_hash"),
	CONSTRAINT "coupon_reservation_hash" CHECK ("coupon_reservations"."reference_hash" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "coupon_reservation_state" CHECK ("coupon_reservations"."state" in ('held','paid','released')),
	CONSTRAINT "coupon_reservation_amount" CHECK ("coupon_reservations"."amount_minor" > 0 and "coupon_reservations"."amount_minor" <= 10000000 and "coupon_reservations"."amount_minor" % 100 = 0)
);
--> statement-breakpoint
CREATE TABLE "coupons" (
	"environment" text NOT NULL,
	"id" text NOT NULL,
	"code" text NOT NULL,
	"amount_minor" integer NOT NULL,
	"min_hats" integer,
	"max_uses" integer NOT NULL,
	"redeemed" integer NOT NULL,
	"held" integer NOT NULL,
	"uses" integer NOT NULL,
	"active" boolean NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"details" jsonb NOT NULL,
	CONSTRAINT "coupons_environment_id_pk" PRIMARY KEY("environment","id"),
	CONSTRAINT "coupon_id" CHECK ("coupons"."id" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "coupon_code_shape" CHECK ("coupons"."code" ~ '^[A-Z0-9][A-Z0-9_-]{2,39}$' and "coupons"."code" not like 'SMELT-%'),
	CONSTRAINT "coupon_amount" CHECK ("coupons"."amount_minor" > 0 and "coupons"."amount_minor" <= 10000000 and "coupons"."amount_minor" % 100 = 0),
	CONSTRAINT "coupon_minimum" CHECK ("coupons"."min_hats" is null or "coupons"."min_hats" between 0 and 198),
	CONSTRAINT "coupon_counters" CHECK ("coupons"."max_uses" between 1 and 1000000 and "coupons"."held" >= 0 and "coupons"."redeemed" >= 0 and "coupons"."uses" >= 0 and "coupons"."uses" <= "coupons"."redeemed" and "coupons"."held" + "coupons"."redeemed" <= "coupons"."max_uses")
);
--> statement-breakpoint
ALTER TABLE "coupon_customers" ADD CONSTRAINT "coupon_customers_environment_coupon_id_coupons_environment_id_fk" FOREIGN KEY ("environment","coupon_id") REFERENCES "public"."coupons"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coupon_reservations" ADD CONSTRAINT "coupon_reservations_environment_coupon_id_coupons_environment_id_fk" FOREIGN KEY ("environment","coupon_id") REFERENCES "public"."coupons"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coupons" ADD CONSTRAINT "coupons_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "coupon_reservation_state" ON "coupon_reservations" USING btree ("environment","coupon_id","state");--> statement-breakpoint
CREATE UNIQUE INDEX "coupon_code" ON "coupons" USING btree ("environment","code");