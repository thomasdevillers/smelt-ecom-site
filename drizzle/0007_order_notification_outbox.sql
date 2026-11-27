CREATE TABLE "order_notification_jobs" (
	"environment" text NOT NULL,
	"id" text NOT NULL,
	"audience" text NOT NULL,
	"source_key" text NOT NULL,
	"order_reference" text,
	"state" text NOT NULL,
	"message" jsonb,
	"provider_id" text,
	"first_attempt_at" timestamp with time zone,
	"deadline_at" timestamp with time zone,
	"available_at" timestamp with time zone,
	"accepted_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_token" text,
	"lease_until" timestamp with time zone,
	"reason" text,
	"recorded_at" timestamp with time zone NOT NULL,
	"source_payload" jsonb,
	CONSTRAINT "order_notification_jobs_environment_id_pk" PRIMARY KEY("environment","id"),
	CONSTRAINT "order_notification_audience" CHECK ("order_notification_jobs"."audience" in ('customer','owner')),
	CONSTRAINT "order_notification_state" CHECK ("order_notification_jobs"."state" in ('queued','sending','retry','accepted','manual_review')),
	CONSTRAINT "order_notification_attempts" CHECK ("order_notification_jobs"."attempts" >= 0),
	CONSTRAINT "order_notification_accepted" CHECK ("order_notification_jobs"."state" <> 'accepted' or (length("order_notification_jobs"."provider_id") > 0) is true),
	CONSTRAINT "order_notification_identity" CHECK (("order_notification_jobs"."source_key" ~ '^smelt:(order-confirmation|owner-order):v1:[a-f0-9]{64}$'
        and "order_notification_jobs"."source_key" = case when "order_notification_jobs"."audience" = 'customer' then 'smelt:order-confirmation:v1:' else 'smelt:owner-order:v1:' end || right("order_notification_jobs"."id", 64)
        and "order_notification_jobs"."id" = case when "order_notification_jobs"."audience" = 'customer' then 'order-confirmation/' else 'owner-order/' end || right("order_notification_jobs"."source_key", 64)) is true),
	CONSTRAINT "order_notification_active_payload" CHECK ("order_notification_jobs"."state" not in ('queued','retry','sending') or (
        "order_notification_jobs"."order_reference" is not null and jsonb_typeof("order_notification_jobs"."message") = 'object'
        and "order_notification_jobs"."first_attempt_at" is not null and "order_notification_jobs"."deadline_at" is not null
        and "order_notification_jobs"."available_at" is not null) is true),
	CONSTRAINT "order_notification_deadline" CHECK (("order_notification_jobs"."first_attempt_at" is null and "order_notification_jobs"."deadline_at" is null)
        or ("order_notification_jobs"."deadline_at" = "order_notification_jobs"."first_attempt_at" + interval '23 hours') is true),
	CONSTRAINT "order_notification_lease" CHECK (("order_notification_jobs"."state" = 'sending' and "order_notification_jobs"."lease_token" is not null and "order_notification_jobs"."lease_until" is not null)
        or ("order_notification_jobs"."state" <> 'sending' and "order_notification_jobs"."lease_token" is null and "order_notification_jobs"."lease_until" is null))
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "notification_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "order_notification_jobs" ADD CONSTRAINT "order_notification_jobs_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_notification_jobs" ADD CONSTRAINT "order_notification_jobs_environment_order_reference_orders_environment_reference_fk" FOREIGN KEY ("environment","order_reference") REFERENCES "public"."orders"("environment","reference") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "order_notification_source" ON "order_notification_jobs" USING btree ("environment","source_key");--> statement-breakpoint
CREATE INDEX "order_notification_due" ON "order_notification_jobs" USING btree ("environment","state","available_at");--> statement-breakpoint
CREATE INDEX "order_notification_deadline" ON "order_notification_jobs" USING btree ("environment","state","deadline_at");--> statement-breakpoint
CREATE INDEX "order_notification_reference" ON "order_notification_jobs" USING btree ("environment","order_reference");