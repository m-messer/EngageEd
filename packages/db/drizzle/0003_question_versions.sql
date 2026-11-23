CREATE TABLE "question_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"question_id" uuid NOT NULL,
	"collection_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"type" text NOT NULL,
	"prompt" text NOT NULL,
	"content" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "question_versions_question_id_number_unique" UNIQUE("question_id","number"),
	CONSTRAINT "question_versions_id_question_id_collection_id_unique" UNIQUE("id","question_id","collection_id"),
	CONSTRAINT "question_versions_number_positive" CHECK ("question_versions"."number" >= 1)
);
--> statement-breakpoint
CREATE TABLE "session_questions" (
	"session_id" uuid NOT NULL,
	"collection_id" uuid NOT NULL,
	"question_id" uuid NOT NULL,
	"question_version_id" uuid NOT NULL,
	CONSTRAINT "session_questions_pk" PRIMARY KEY("session_id","question_id"),
	CONSTRAINT "session_questions_session_question_version_unique" UNIQUE("session_id","question_id","question_version_id")
);
--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "responses" ADD COLUMN "question_version_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "question_versions" ADD CONSTRAINT "question_versions_question_fk" FOREIGN KEY ("question_id","collection_id") REFERENCES "public"."questions"("id","collection_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session_questions" ADD CONSTRAINT "session_questions_session_fk" FOREIGN KEY ("session_id","collection_id") REFERENCES "public"."sessions"("id","collection_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session_questions" ADD CONSTRAINT "session_questions_question_version_fk" FOREIGN KEY ("question_version_id","question_id","collection_id") REFERENCES "public"."question_versions"("id","question_id","collection_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "session_questions_question_version_id_idx" ON "session_questions" USING btree ("question_version_id");--> statement-breakpoint
ALTER TABLE "responses" ADD CONSTRAINT "responses_session_question_version_fk" FOREIGN KEY ("session_id","question_id","question_version_id") REFERENCES "public"."session_questions"("session_id","question_id","question_version_id") ON DELETE no action ON UPDATE no action;