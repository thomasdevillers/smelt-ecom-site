CREATE TABLE "inventory_balances" (
	"environment" text PRIMARY KEY NOT NULL,
	"green" integer NOT NULL,
	"cream" integer NOT NULL,
	CONSTRAINT "inventory_balances_nonnegative" CHECK ("inventory_balances"."green" >= 0 and "inventory_balances"."cream" >= 0)
);
--> statement-breakpoint
CREATE TABLE "inventory_source_markers" (
	"environment" text NOT NULL,
	"source_key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"expires_at" timestamp with time zone,
	CONSTRAINT "inventory_source_markers_environment_source_key_pk" PRIMARY KEY("environment","source_key")
);
--> statement-breakpoint
CREATE TABLE "legacy_stock_reservations" (
	"environment" text NOT NULL,
	"reference" text NOT NULL,
	"state" text NOT NULL,
	"source_value" text,
	"green" integer,
	"cream" integer,
	"due_at" timestamp with time zone,
	CONSTRAINT "legacy_stock_reservations_environment_reference_pk" PRIMARY KEY("environment","reference"),
	CONSTRAINT "legacy_stock_state" CHECK ("legacy_stock_reservations"."state" in ('held','paid','released')),
	CONSTRAINT "legacy_stock_known_hold" CHECK ("legacy_stock_reservations"."state" <> 'held' or ("legacy_stock_reservations"."green" >= 0 and "legacy_stock_reservations"."cream" >= 0 and "legacy_stock_reservations"."source_value" is not null) is true)
);
--> statement-breakpoint
CREATE TABLE "preorder_batches" (
	"environment" text NOT NULL,
	"batch" text NOT NULL,
	"green" integer NOT NULL,
	"cream" integer NOT NULL,
	"received" jsonb,
	CONSTRAINT "preorder_batches_environment_batch_pk" PRIMARY KEY("environment","batch"),
	CONSTRAINT "preorder_capacity_nonnegative" CHECK ("preorder_batches"."green" >= 0 and "preorder_batches"."cream" >= 0)
);
--> statement-breakpoint
CREATE TABLE "purchase_allocations" (
	"environment" text NOT NULL,
	"reference" text NOT NULL,
	"payload" jsonb NOT NULL,
	CONSTRAINT "purchase_allocations_environment_reference_pk" PRIMARY KEY("environment","reference"),
	CONSTRAINT "purchase_allocation_state" CHECK (("purchase_allocations"."payload"->>'status' in ('held','paid','released','expired')) is true),
	CONSTRAINT "purchase_allocation_quantities" CHECK ((
    ("purchase_allocations"."payload"->>'green')::integer >= 0 and ("purchase_allocations"."payload"->>'cream')::integer >= 0 and
    coalesce(("purchase_allocations"."payload"->>'preorderGreen')::integer, 0) between 0 and ("purchase_allocations"."payload"->>'green')::integer and
    coalesce(("purchase_allocations"."payload"->>'preorderCream')::integer, 0) between 0 and ("purchase_allocations"."payload"->>'cream')::integer
  ) is true)
);
--> statement-breakpoint
ALTER TABLE "inventory_balances" ADD CONSTRAINT "inventory_balances_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_source_markers" ADD CONSTRAINT "inventory_source_markers_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "legacy_stock_reservations" ADD CONSTRAINT "legacy_stock_reservations_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preorder_batches" ADD CONSTRAINT "preorder_batches_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_allocations" ADD CONSTRAINT "purchase_allocations_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;
