CREATE TABLE "hat_conversation_turns" (
	"deployment" text NOT NULL,
	"conversation_id" text NOT NULL,
	"id" text NOT NULL,
	"sequence" integer NOT NULL,
	"asked_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"status" text NOT NULL,
	"payload" jsonb NOT NULL,
	CONSTRAINT "hat_conversation_turns_deployment_conversation_id_id_pk" PRIMARY KEY("deployment","conversation_id","id"),
	CONSTRAINT "hat_turn_sequence_positive" CHECK ("hat_conversation_turns"."sequence" > 0),
	CONSTRAINT "hat_turn_status" CHECK ("hat_conversation_turns"."status" in ('pending','answered','error')),
	CONSTRAINT "hat_turn_payload_identity" CHECK ((jsonb_typeof("hat_conversation_turns"."payload") = 'object' and "hat_conversation_turns"."payload"->>'id' = "hat_conversation_turns"."id"
        and ("hat_conversation_turns"."payload"->>'sequence')::integer = "hat_conversation_turns"."sequence"
        and "hat_conversation_turns"."payload"->>'status' = "hat_conversation_turns"."status"
        and ("hat_conversation_turns"."payload"->>'askedAt')::timestamptz = "hat_conversation_turns"."asked_at"
        and (("hat_conversation_turns"."payload"->>'finishedAt')::timestamptz is not distinct from "hat_conversation_turns"."finished_at")
        and length("hat_conversation_turns"."payload"->>'question') > 0) is true),
	CONSTRAINT "hat_turn_completion" CHECK (("hat_conversation_turns"."status" = 'pending' and "hat_conversation_turns"."finished_at" is null)
        or ("hat_conversation_turns"."status" <> 'pending' and "hat_conversation_turns"."finished_at" >= "hat_conversation_turns"."asked_at"))
);
--> statement-breakpoint
CREATE TABLE "hat_conversations" (
	"deployment" text NOT NULL,
	"id" text NOT NULL,
	"first_question" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"turn_count" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "hat_conversations_deployment_id_pk" PRIMARY KEY("deployment","id"),
	CONSTRAINT "hat_conversation_turn_count" CHECK ("hat_conversations"."turn_count" >= 0),
	CONSTRAINT "hat_conversation_dates" CHECK ("hat_conversations"."updated_at" >= "hat_conversations"."started_at"),
	CONSTRAINT "hat_conversation_retention" CHECK ("hat_conversations"."expires_at" = "hat_conversations"."updated_at" + interval '2160 hours')
);
--> statement-breakpoint
ALTER TABLE "hat_conversation_turns" ADD CONSTRAINT "hat_conversation_turns_deployment_conversation_id_hat_conversations_deployment_id_fk" FOREIGN KEY ("deployment","conversation_id") REFERENCES "public"."hat_conversations"("deployment","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "hat_turn_sequence" ON "hat_conversation_turns" USING btree ("deployment","conversation_id","sequence");--> statement-breakpoint
CREATE INDEX "hat_conversation_page" ON "hat_conversations" USING btree ("deployment","started_at","id");--> statement-breakpoint
CREATE INDEX "hat_conversation_expiry" ON "hat_conversations" USING btree ("expires_at");
