CREATE TABLE "answer_groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"collection_id" uuid NOT NULL,
	"question_id" uuid NOT NULL,
	"question_version_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"latex" text NOT NULL,
	"correct" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "answer_groups_session_id_question_id_position_unique" UNIQUE("session_id","question_id","position"),
	CONSTRAINT "answer_groups_position_range" CHECK ("answer_groups"."position" between 0 and 49)
);
--> statement-breakpoint
ALTER TABLE "answer_groups" ADD CONSTRAINT "answer_groups_session_id_collection_id_sessions_fk" FOREIGN KEY ("session_id","collection_id") REFERENCES "public"."sessions"("id","collection_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "answer_groups" ADD CONSTRAINT "answer_groups_session_question_version_fk" FOREIGN KEY ("session_id","question_id","question_version_id") REFERENCES "public"."session_questions"("session_id","question_id","question_version_id") ON DELETE cascade ON UPDATE no action;