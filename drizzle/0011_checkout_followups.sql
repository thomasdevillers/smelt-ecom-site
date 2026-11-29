CREATE TABLE "followup_due" (
	"environment" text NOT NULL,
	"kind" text NOT NULL,
	"id" text NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	CONSTRAINT "followup_due_environment_kind_id_pk" PRIMARY KEY("environment","kind","id"),
	CONSTRAINT "followup_due_kind" CHECK ("followup_due"."kind" in ('owner','customer'))
);
--> statement-breakpoint
CREATE TABLE "followup_leads" (
	"environment" text NOT NULL,
	"id" text NOT NULL,
	"payload" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "followup_leads_environment_id_pk" PRIMARY KEY("environment","id"),
	CONSTRAINT "followup_lead_identity" CHECK (("followup_leads"."payload"->>'id' = "followup_leads"."id" and jsonb_typeof("followup_leads"."payload") = 'object') is true)
);
--> statement-breakpoint
CREATE TABLE "followup_notices" (
	"environment" text NOT NULL,
	"email_hash" text NOT NULL,
	"payload" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"state" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone,
	"deadline_at" timestamp with time zone NOT NULL,
	"lease_token" text,
	"lease_until" timestamp with time zone,
	"reason" text,
	CONSTRAINT "followup_notices_environment_email_hash_pk" PRIMARY KEY("environment","email_hash"),
	CONSTRAINT "followup_notice_hash" CHECK ("followup_notices"."email_hash" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "followup_notice_state" CHECK ("followup_notices"."state" in ('queued','sending','retry','accepted','manual_review')),
	CONSTRAINT "followup_notice_attempts" CHECK ("followup_notices"."attempts" >= 0),
	CONSTRAINT "followup_notice_payload" CHECK ((jsonb_typeof("followup_notices"."payload") = 'object' and jsonb_typeof("followup_notices"."payload"->'lead') = 'object' and jsonb_typeof("followup_notices"."payload"->'message') = 'object' and jsonb_typeof("followup_notices"."payload"->'startedAt') = 'number' and jsonb_typeof("followup_notices"."payload"->'delivered') = 'boolean') is true),
	CONSTRAINT "followup_notice_delivered" CHECK ((("followup_notices"."state" = 'accepted') = (("followup_notices"."payload"->>'delivered')::boolean)) is true),
	CONSTRAINT "followup_notice_deadline" CHECK ("followup_notices"."deadline_at" = to_timestamp(("followup_notices"."payload"->>'startedAt')::double precision / 1000) + interval '23 hours'),
	CONSTRAINT "followup_notice_lease" CHECK (("followup_notices"."state" = 'sending' and "followup_notices"."lease_token" is not null and "followup_notices"."lease_until" is not null) or ("followup_notices"."state" <> 'sending' and "followup_notices"."lease_token" is null and "followup_notices"."lease_until" is null))
);
--> statement-breakpoint
ALTER TABLE "followup_due" ADD CONSTRAINT "followup_due_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "followup_leads" ADD CONSTRAINT "followup_leads_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "followup_notices" ADD CONSTRAINT "followup_notices_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "followup_due_time" ON "followup_due" USING btree ("environment","kind","due_at");--> statement-breakpoint
CREATE INDEX "followup_lead_expiry" ON "followup_leads" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "followup_notice_expiry" ON "followup_notices" USING btree ("expires_at");