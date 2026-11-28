CREATE TABLE "restock_confirmation_jobs" (
	"environment" text NOT NULL,
	"id" text NOT NULL,
	"signup_id" text,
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
	CONSTRAINT "restock_confirmation_jobs_environment_id_pk" PRIMARY KEY("environment","id"),
	CONSTRAINT "restock_confirmation_state" CHECK ("restock_confirmation_jobs"."state" in ('queued','sending','retry','accepted','manual_review')),
	CONSTRAINT "restock_confirmation_attempts" CHECK ("restock_confirmation_jobs"."attempts" >= 0),
	CONSTRAINT "restock_confirmation_identity" CHECK (("restock_confirmation_jobs"."id" ~ ('^restock-confirmation/' || "restock_confirmation_jobs"."environment" || '/[a-f0-9]{64}/[a-f0-9]{64}$')) is true),
	CONSTRAINT "restock_confirmation_accepted" CHECK ("restock_confirmation_jobs"."state" <> 'accepted' or (length("restock_confirmation_jobs"."provider_id") > 0) is true),
	CONSTRAINT "restock_confirmation_active" CHECK ("restock_confirmation_jobs"."state" not in ('queued','retry','sending') or (jsonb_typeof("restock_confirmation_jobs"."message") = 'object' and "restock_confirmation_jobs"."first_attempt_at" is not null and "restock_confirmation_jobs"."deadline_at" is not null and "restock_confirmation_jobs"."available_at" is not null) is true),
	CONSTRAINT "restock_confirmation_deadline" CHECK (("restock_confirmation_jobs"."first_attempt_at" is null and "restock_confirmation_jobs"."deadline_at" is null) or ("restock_confirmation_jobs"."deadline_at" = "restock_confirmation_jobs"."first_attempt_at" + interval '23 hours') is true),
	CONSTRAINT "restock_confirmation_lease" CHECK (("restock_confirmation_jobs"."state" = 'sending' and "restock_confirmation_jobs"."lease_token" is not null and "restock_confirmation_jobs"."lease_until" is not null) or ("restock_confirmation_jobs"."state" <> 'sending' and "restock_confirmation_jobs"."lease_token" is null and "restock_confirmation_jobs"."lease_until" is null))
);
--> statement-breakpoint
CREATE TABLE "restock_lists" (
	"environment" text NOT NULL,
	"source_key" text NOT NULL,
	"channel" text NOT NULL,
	"expires_at" timestamp with time zone,
	CONSTRAINT "restock_lists_environment_source_key_pk" PRIMARY KEY("environment","source_key"),
	CONSTRAINT "restock_list_channel" CHECK ("restock_lists"."channel" in ('whatsapp','email')),
	CONSTRAINT "restock_list_identity" CHECK (("restock_lists"."source_key" like case when "restock_lists"."channel" = 'email' then 'smelt:restock-email:v1:' else 'smelt:restock:v1:' end || "restock_lists"."environment" || case when "restock_lists"."channel" = 'email' then '' else ':%' end) is true),
	CONSTRAINT "restock_list_expiry" CHECK ("restock_lists"."channel" <> 'email' or "restock_lists"."expires_at" is null)
);
--> statement-breakpoint
CREATE TABLE "restock_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"environment" text NOT NULL,
	"source_key" text NOT NULL,
	"source_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	CONSTRAINT "restock_request_payload" CHECK ((jsonb_typeof("restock_requests"."payload") = 'object' and "restock_requests"."payload"->>'id' = "restock_requests"."source_id") is true)
);
--> statement-breakpoint
ALTER TABLE "restock_confirmation_jobs" ADD CONSTRAINT "restock_confirmation_jobs_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restock_confirmation_jobs" ADD CONSTRAINT "restock_confirmation_jobs_signup_id_restock_requests_id_fk" FOREIGN KEY ("signup_id") REFERENCES "public"."restock_requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restock_lists" ADD CONSTRAINT "restock_lists_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restock_requests" ADD CONSTRAINT "restock_requests_environment_source_key_restock_lists_environment_source_key_fk" FOREIGN KEY ("environment","source_key") REFERENCES "public"."restock_lists"("environment","source_key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "restock_confirmation_due" ON "restock_confirmation_jobs" USING btree ("environment","state","available_at");--> statement-breakpoint
CREATE INDEX "restock_confirmation_deadline" ON "restock_confirmation_jobs" USING btree ("environment","state","deadline_at");--> statement-breakpoint
CREATE INDEX "restock_confirmation_signup" ON "restock_confirmation_jobs" USING btree ("signup_id");--> statement-breakpoint
CREATE INDEX "restock_list_expiry" ON "restock_lists" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "restock_request_source" ON "restock_requests" USING btree ("environment","source_key","source_id");