ALTER TABLE "sessions" ADD COLUMN "qa_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "qa_per_minute" integer DEFAULT 5 NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_qa_per_minute_range" CHECK ("sessions"."qa_per_minute" between 1 and 30);