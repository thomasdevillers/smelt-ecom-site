CREATE TABLE "review_campaign_history" (
	"environment" text NOT NULL,
	"campaign" text NOT NULL,
	"kind" text NOT NULL,
	"reference_hash" text NOT NULL,
	"payload" jsonb NOT NULL,
	CONSTRAINT "review_campaign_history_environment_campaign_kind_reference_hash_pk" PRIMARY KEY("environment","campaign","kind","reference_hash"),
	CONSTRAINT "review_campaign_kind" CHECK ("review_campaign_history"."kind" in ('request','delivery')),
	CONSTRAINT "review_campaign_reference" CHECK ("review_campaign_history"."reference_hash" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "review_campaign_payload" CHECK ((jsonb_typeof("review_campaign_history"."payload") = 'object' and length("review_campaign_history"."payload"->>'status') > 0) is true)
);
--> statement-breakpoint
CREATE TABLE "review_outreach_receipts" (
	"environment" text NOT NULL,
	"kind" text NOT NULL,
	"id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"state" text NOT NULL,
	"message" jsonb,
	"first_attempt_at" timestamp with time zone,
	"deadline_at" timestamp with time zone,
	"available_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_token" text,
	"lease_until" timestamp with time zone,
	"reason" text,
	CONSTRAINT "review_outreach_receipts_environment_kind_id_pk" PRIMARY KEY("environment","kind","id"),
	CONSTRAINT "review_outreach_kind" CHECK ("review_outreach_receipts"."kind" in ('request','reward')),
	CONSTRAINT "review_outreach_identity" CHECK (("review_outreach_receipts"."kind" = 'request' and "review_outreach_receipts"."id" ~ '^[a-f0-9]{64}$') or ("review_outreach_receipts"."kind" = 'reward' and length("review_outreach_receipts"."id") between 1 and 256)),
	CONSTRAINT "review_outreach_state" CHECK ("review_outreach_receipts"."state" in ('queued','sending','retry','accepted','terminal','manual_review')),
	CONSTRAINT "review_outreach_payload" CHECK ((jsonb_typeof("review_outreach_receipts"."payload") = 'object' and "review_outreach_receipts"."payload"->>'status' in ('pending','accepted','skipped','manual')) is true),
	CONSTRAINT "review_outreach_accepted" CHECK (("review_outreach_receipts"."state" = 'accepted') = ("review_outreach_receipts"."payload"->>'status' = 'accepted')),
	CONSTRAINT "review_outreach_provider" CHECK ("review_outreach_receipts"."state" <> 'accepted' or (length("review_outreach_receipts"."payload"->>'id') > 0 and length("review_outreach_receipts"."payload"->>'acceptedAt') > 0) is true),
	CONSTRAINT "review_outreach_attempts" CHECK ("review_outreach_receipts"."attempts" >= 0),
	CONSTRAINT "review_outreach_deadline" CHECK (("review_outreach_receipts"."first_attempt_at" is null and "review_outreach_receipts"."deadline_at" is null) or ("review_outreach_receipts"."deadline_at" = "review_outreach_receipts"."first_attempt_at" + interval '23 hours') is true),
	CONSTRAINT "review_outreach_active" CHECK ("review_outreach_receipts"."state" not in ('queued','sending','retry') or ("review_outreach_receipts"."payload"->>'status' = 'pending' and jsonb_typeof("review_outreach_receipts"."message") = 'object' and "review_outreach_receipts"."first_attempt_at" is not null and "review_outreach_receipts"."available_at" is not null) is true),
	CONSTRAINT "review_outreach_lease" CHECK (("review_outreach_receipts"."state" = 'sending' and "review_outreach_receipts"."lease_token" is not null and "review_outreach_receipts"."lease_until" is not null) or ("review_outreach_receipts"."state" <> 'sending' and "review_outreach_receipts"."lease_token" is null and "review_outreach_receipts"."lease_until" is null))
);
--> statement-breakpoint
ALTER TABLE "review_campaign_history" ADD CONSTRAINT "review_campaign_history_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_outreach_receipts" ADD CONSTRAINT "review_outreach_receipts_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "review_outreach_idempotency" ON "review_outreach_receipts" USING btree ("environment","idempotency_key");