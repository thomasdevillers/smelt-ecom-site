CREATE TABLE "cart_campaigns" (
	"environment" text NOT NULL,
	"id" text NOT NULL,
	"generation" text NOT NULL,
	"payload" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "cart_campaigns_environment_id_pk" PRIMARY KEY("environment","id"),
	CONSTRAINT "cart_campaign_identity" CHECK (("cart_campaigns"."payload"->>'id' = "cart_campaigns"."id" and "cart_campaigns"."generation" ~ '^[a-f0-9]{64}$') is true)
);
--> statement-breakpoint
CREATE TABLE "cart_email_receipts" (
	"environment" text NOT NULL,
	"id" text NOT NULL,
	"campaign_id" text NOT NULL,
	"generation" text NOT NULL,
	"step" integer NOT NULL,
	"idempotency_key" text NOT NULL,
	"payload" jsonb,
	"message" jsonb,
	"state" text NOT NULL,
	"provider_id" text,
	"first_attempt_at" timestamp with time zone,
	"deadline_at" timestamp with time zone,
	"available_at" timestamp with time zone,
	"physical_expires_at" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_token" text,
	"lease_until" timestamp with time zone,
	"reason" text,
	CONSTRAINT "cart_email_receipts_environment_id_pk" PRIMARY KEY("environment","id"),
	CONSTRAINT "cart_email_identity" CHECK ("cart_email_receipts"."id" ~ '^[a-f0-9]{64}$' and "cart_email_receipts"."generation" ~ '^[a-f0-9]{64}$' and "cart_email_receipts"."step" between 0 and 2),
	CONSTRAINT "cart_email_state" CHECK ("cart_email_receipts"."state" in ('queued','sending','retry','accepted','manual_review')),
	CONSTRAINT "cart_email_attempts" CHECK ("cart_email_receipts"."attempts" >= 0),
	CONSTRAINT "cart_email_accepted" CHECK ("cart_email_receipts"."state" <> 'accepted' or (length("cart_email_receipts"."provider_id") > 0 and ("cart_email_receipts"."payload" is null or ("cart_email_receipts"."payload"->>'status' = 'accepted' and "cart_email_receipts"."payload"->>'id' = "cart_email_receipts"."provider_id") is true)) is true),
	CONSTRAINT "cart_email_deadline" CHECK (("cart_email_receipts"."first_attempt_at" is null and "cart_email_receipts"."deadline_at" is null) or ("cart_email_receipts"."deadline_at" = "cart_email_receipts"."first_attempt_at" + interval '23 hours') is true),
	CONSTRAINT "cart_email_active" CHECK ("cart_email_receipts"."state" not in ('queued','sending','retry') or (jsonb_typeof("cart_email_receipts"."message") = 'object' and "cart_email_receipts"."first_attempt_at" is not null and "cart_email_receipts"."available_at" is not null and "cart_email_receipts"."payload"->>'status' = 'pending') is true),
	CONSTRAINT "cart_email_lease" CHECK (("cart_email_receipts"."state" = 'sending' and "cart_email_receipts"."lease_token" is not null and "cart_email_receipts"."lease_until" is not null) or ("cart_email_receipts"."state" <> 'sending' and "cart_email_receipts"."lease_token" is null and "cart_email_receipts"."lease_until" is null))
);
--> statement-breakpoint
CREATE TABLE "cart_links" (
	"environment" text NOT NULL,
	"kind" text NOT NULL,
	"token_digest" text NOT NULL,
	"payload" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "cart_links_environment_kind_token_digest_pk" PRIMARY KEY("environment","kind","token_digest"),
	CONSTRAINT "cart_link_kind" CHECK ("cart_links"."kind" in ('recovery','unsubscribe')),
	CONSTRAINT "cart_link_digest" CHECK ("cart_links"."token_digest" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "cart_link_payload" CHECK ((("cart_links"."kind" = 'recovery' and jsonb_typeof("cart_links"."payload") = 'string') or ("cart_links"."kind" = 'unsubscribe' and jsonb_typeof("cart_links"."payload") = 'object' and length("cart_links"."payload"->>'email') > 0 and length("cart_links"."payload"->>'id') > 0)) is true)
);
--> statement-breakpoint
CREATE TABLE "cart_suppressions" (
	"environment" text NOT NULL,
	"email_hash" text NOT NULL,
	"payload" jsonb NOT NULL,
	CONSTRAINT "cart_suppressions_environment_email_hash_pk" PRIMARY KEY("environment","email_hash"),
	CONSTRAINT "cart_suppression_hash" CHECK ("cart_suppressions"."email_hash" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE TABLE "voucher_bodies" (
	"environment" text NOT NULL,
	"id" text NOT NULL,
	"amount_minor" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"physical_expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "voucher_bodies_environment_id_pk" PRIMARY KEY("environment","id"),
	CONSTRAINT "voucher_body_hash" CHECK ("voucher_bodies"."id" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "voucher_body_amount" CHECK (("voucher_bodies"."amount_minor" = 5000 and ("voucher_bodies"."payload"->>'amount')::integer * 100 = "voucher_bodies"."amount_minor") is true),
	CONSTRAINT "voucher_body_source" CHECK (("voucher_bodies"."payload"->>'source' in ('review','abandoned_cart') and jsonb_typeof("voucher_bodies"."payload") = 'object') is true)
);
--> statement-breakpoint
CREATE TABLE "voucher_reservations" (
	"environment" text NOT NULL,
	"reference_hash" text NOT NULL,
	"reference" text,
	"voucher_id" text NOT NULL,
	"state" text NOT NULL,
	"amount_minor" integer,
	"reserved_at" timestamp with time zone,
	"paid_at" timestamp with time zone,
	"released_at" timestamp with time zone,
	"source_expires_at" timestamp with time zone,
	"source_value" text,
	CONSTRAINT "voucher_reservations_environment_reference_hash_pk" PRIMARY KEY("environment","reference_hash"),
	CONSTRAINT "voucher_reservation_identity" CHECK ("voucher_reservations"."reference_hash" ~ '^[a-f0-9]{64}$' and "voucher_reservations"."voucher_id" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "voucher_reservation_state" CHECK ("voucher_reservations"."state" in ('held','paid','released','unknown')),
	CONSTRAINT "voucher_reservation_amount" CHECK ("voucher_reservations"."amount_minor" is null or "voucher_reservations"."amount_minor" = 5000),
	CONSTRAINT "voucher_reservation_known" CHECK ("voucher_reservations"."state" not in ('held','paid') or ("voucher_reservations"."amount_minor" = 5000 and length("voucher_reservations"."reference") > 0) is true)
);
--> statement-breakpoint
CREATE TABLE "voucher_reward_due" (
	"environment" text NOT NULL,
	"review_id" text NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	CONSTRAINT "voucher_reward_due_environment_review_id_pk" PRIMARY KEY("environment","review_id")
);
--> statement-breakpoint
CREATE TABLE "voucher_rewards" (
	"environment" text NOT NULL,
	"review_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	"physical_expires_at" timestamp with time zone,
	CONSTRAINT "voucher_rewards_environment_review_id_pk" PRIMARY KEY("environment","review_id"),
	CONSTRAINT "voucher_reward_identity" CHECK (("voucher_rewards"."payload"->>'reviewId' = "voucher_rewards"."review_id") is true)
);
--> statement-breakpoint
ALTER TABLE "cart_campaigns" ADD CONSTRAINT "cart_campaigns_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cart_email_receipts" ADD CONSTRAINT "cart_email_receipts_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cart_links" ADD CONSTRAINT "cart_links_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cart_suppressions" ADD CONSTRAINT "cart_suppressions_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voucher_bodies" ADD CONSTRAINT "voucher_bodies_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voucher_reservations" ADD CONSTRAINT "voucher_reservations_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voucher_reward_due" ADD CONSTRAINT "voucher_reward_due_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voucher_rewards" ADD CONSTRAINT "voucher_rewards_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "cart_campaign_generation" ON "cart_campaigns" USING btree ("environment","generation");--> statement-breakpoint
CREATE INDEX "cart_campaign_expiry" ON "cart_campaigns" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "cart_email_generation_step" ON "cart_email_receipts" USING btree ("environment","generation","step");--> statement-breakpoint
CREATE INDEX "cart_email_due" ON "cart_email_receipts" USING btree ("environment","state","available_at");--> statement-breakpoint
CREATE INDEX "cart_email_expiry" ON "cart_email_receipts" USING btree ("physical_expires_at");--> statement-breakpoint
CREATE INDEX "cart_link_expiry" ON "cart_links" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "voucher_body_expiry" ON "voucher_bodies" USING btree ("physical_expires_at");--> statement-breakpoint
CREATE INDEX "voucher_reservation_voucher" ON "voucher_reservations" USING btree ("environment","voucher_id");--> statement-breakpoint
CREATE INDEX "voucher_reward_due_time" ON "voucher_reward_due" USING btree ("environment","due_at");