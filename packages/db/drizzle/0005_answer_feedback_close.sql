ALTER TABLE "sessions" ADD COLUMN "question_closed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "answer_revealed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_question_closed_on_screen" CHECK (not "sessions"."question_closed" or "sessions"."current_question_id" is not null);--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_answer_revealed_closed" CHECK (not "sessions"."answer_revealed" or "sessions"."question_closed");