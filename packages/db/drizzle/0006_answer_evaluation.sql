ALTER TABLE "responses" ADD COLUMN "evaluation" jsonb;--> statement-breakpoint
ALTER TABLE "responses" ADD COLUMN "answer_revision" integer DEFAULT 0 NOT NULL;