CREATE TABLE "cart_receipt_bindings" (
	"environment" text NOT NULL,
	"generation" text NOT NULL,
	"step" integer NOT NULL,
	"receipt_id" text NOT NULL,
	CONSTRAINT "cart_receipt_bindings_environment_generation_step_pk" PRIMARY KEY("environment","generation","step"),
	CONSTRAINT "cart_receipt_binding_identity" CHECK ("cart_receipt_bindings"."generation" ~ '^[a-f0-9]{64}$' and "cart_receipt_bindings"."step" between 0 and 2)
);
--> statement-breakpoint
ALTER TABLE "cart_receipt_bindings" ADD CONSTRAINT "cart_receipt_bindings_environment_environments_id_fk" FOREIGN KEY ("environment") REFERENCES "public"."environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cart_receipt_bindings" ADD CONSTRAINT "cart_receipt_bindings_environment_receipt_id_cart_email_receipts_environment_id_fk" FOREIGN KEY ("environment","receipt_id") REFERENCES "public"."cart_email_receipts"("environment","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cart_receipt_binding_source" ON "cart_receipt_bindings" USING btree ("environment","receipt_id");