CREATE TABLE "email_audit_reports" (
	"environment" text PRIMARY KEY NOT NULL,
	"ran_at" timestamp with time zone NOT NULL,
	"report" jsonb NOT NULL,
	CONSTRAINT "email_audit_report_shape" CHECK ((jsonb_typeof("email_audit_reports"."report") = 'object' and jsonb_typeof("email_audit_reports"."report"->'issues') = 'array') is true)
);
--> statement-breakpoint
CREATE TABLE "email_audit_resolutions" (
	"environment" text NOT NULL,
	"reference" text NOT NULL,
	"handled_at" timestamp with time zone NOT NULL,
	CONSTRAINT "email_audit_resolutions_environment_reference_pk" PRIMARY KEY("environment","reference")
);
--> statement-breakpoint
ALTER TABLE "email_audit_reports" ADD CONSTRAINT "email_audit_reports_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_audit_resolutions" ADD CONSTRAINT "email_audit_resolutions_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;
