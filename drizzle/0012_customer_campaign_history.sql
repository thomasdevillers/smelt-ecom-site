CREATE TABLE "customer_campaign_attempts" (
	"environment" text NOT NULL,
	"campaign" text NOT NULL,
	"day" text NOT NULL,
	"attempts" integer NOT NULL,
	CONSTRAINT "customer_campaign_attempts_environment_campaign_day_pk" PRIMARY KEY("environment","campaign","day"),
	CONSTRAINT "customer_campaign_day" CHECK ("customer_campaign_attempts"."day" ~ '^\d{4}-\d{2}-\d{2}$'),
	CONSTRAINT "customer_campaign_attempts" CHECK ("customer_campaign_attempts"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "customer_campaign_receipts" (
	"environment" text NOT NULL,
	"campaign" text NOT NULL,
	"recipient_hash" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"message" jsonb,
	CONSTRAINT "customer_campaign_receipts_environment_campaign_recipient_hash_pk" PRIMARY KEY("environment","campaign","recipient_hash"),
	CONSTRAINT "customer_campaign_recipient" CHECK ("customer_campaign_receipts"."recipient_hash" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "customer_campaign_payload" CHECK ((jsonb_typeof("customer_campaign_receipts"."payload") = 'object' and "customer_campaign_receipts"."payload"->>'status' in ('pending','accepted','rejected') and "customer_campaign_receipts"."payload"->>'idempotencyKey' = "customer_campaign_receipts"."idempotency_key" and jsonb_typeof("customer_campaign_receipts"."payload"->'references') = 'array') is true),
	CONSTRAINT "customer_campaign_accepted" CHECK ("customer_campaign_receipts"."payload"->>'status' <> 'accepted' or (length("customer_campaign_receipts"."payload"->>'emailId') > 0 and length("customer_campaign_receipts"."payload"->>'acceptedAt') > 0) is true)
);
--> statement-breakpoint
ALTER TABLE "customer_campaign_attempts" ADD CONSTRAINT "customer_campaign_attempts_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_campaign_receipts" ADD CONSTRAINT "customer_campaign_receipts_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "customer_campaign_idempotency" ON "customer_campaign_receipts" USING btree ("environment","idempotency_key");