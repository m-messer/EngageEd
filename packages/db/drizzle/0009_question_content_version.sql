ALTER TABLE "question_versions" ADD COLUMN "content_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "content_version" integer DEFAULT 1 NOT NULL;