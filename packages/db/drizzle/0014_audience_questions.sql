CREATE TABLE "audience_questions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"participant_id" uuid NOT NULL,
	"question_id" uuid,
	"text" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audience_questions_text_length" CHECK (char_length("audience_questions"."text") between 1 and 200)
);
--> statement-breakpoint
ALTER TABLE "audience_questions" ADD CONSTRAINT "audience_questions_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audience_questions" ADD CONSTRAINT "audience_questions_participant_id_session_id_participants_fk" FOREIGN KEY ("participant_id","session_id") REFERENCES "public"."participants"("id","session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audience_questions_session_id_created_at_id_idx" ON "audience_questions" USING btree ("session_id","created_at","id");--> statement-breakpoint
CREATE INDEX "audience_questions_participant_id_idx" ON "audience_questions" USING btree ("participant_id");