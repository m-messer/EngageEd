CREATE TYPE "public"."session_status" AS ENUM('draft', 'live', 'ended');--> statement-breakpoint
CREATE TABLE "collections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"title" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "collections_id_owner_id_unique" UNIQUE("id","owner_id"),
	CONSTRAINT "collections_title_length" CHECK (char_length("collections"."title") between 1 and 200)
);
--> statement-breakpoint
CREATE TABLE "participants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"display_name" text NOT NULL,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "participants_id_session_id_unique" UNIQUE("id","session_id"),
	CONSTRAINT "participants_display_name_length" CHECK (char_length("participants"."display_name") between 1 and 80)
);
--> statement-breakpoint
CREATE TABLE "questions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"collection_id" uuid NOT NULL,
	"type" text NOT NULL,
	"position" integer NOT NULL,
	"prompt" text NOT NULL,
	"content" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "questions_id_collection_id_unique" UNIQUE("id","collection_id"),
	CONSTRAINT "questions_position_non_negative" CHECK ("questions"."position" >= 0)
);
--> statement-breakpoint
CREATE TABLE "responses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"collection_id" uuid NOT NULL,
	"participant_id" uuid NOT NULL,
	"question_id" uuid NOT NULL,
	"answer" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "responses_session_id_question_id_participant_id_unique" UNIQUE("session_id","question_id","participant_id")
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"collection_id" uuid NOT NULL,
	"join_code" text NOT NULL,
	"status" "session_status" DEFAULT 'draft' NOT NULL,
	"current_question_id" uuid,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_id_collection_id_unique" UNIQUE("id","collection_id"),
	CONSTRAINT "sessions_join_code_upper_case" CHECK ("sessions"."join_code" = upper("sessions"."join_code")),
	CONSTRAINT "sessions_join_code_length" CHECK (char_length("sessions"."join_code") between 4 and 12)
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"oidc_issuer" text NOT NULL,
	"oidc_subject" text NOT NULL,
	"email" text NOT NULL,
	"display_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_oidc_issuer_oidc_subject_unique" UNIQUE("oidc_issuer","oidc_subject"),
	CONSTRAINT "users_email_length" CHECK (char_length("users"."email") between 1 and 320),
	CONSTRAINT "users_display_name_length" CHECK (char_length("users"."display_name") between 1 and 80),
	CONSTRAINT "users_oidc_issuer_length" CHECK (char_length("users"."oidc_issuer") between 1 and 2048),
	CONSTRAINT "users_oidc_subject_length" CHECK (char_length("users"."oidc_subject") between 1 and 255)
);
--> statement-breakpoint
ALTER TABLE "collections" ADD CONSTRAINT "collections_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "participants" ADD CONSTRAINT "participants_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_collection_id_collections_id_fk" FOREIGN KEY ("collection_id") REFERENCES "public"."collections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "responses" ADD CONSTRAINT "responses_session_id_collection_id_sessions_fk" FOREIGN KEY ("session_id","collection_id") REFERENCES "public"."sessions"("id","collection_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "responses" ADD CONSTRAINT "responses_question_id_collection_id_questions_fk" FOREIGN KEY ("question_id","collection_id") REFERENCES "public"."questions"("id","collection_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "responses" ADD CONSTRAINT "responses_participant_id_session_id_participants_fk" FOREIGN KEY ("participant_id","session_id") REFERENCES "public"."participants"("id","session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_collection_id_owner_id_collections_fk" FOREIGN KEY ("collection_id","owner_id") REFERENCES "public"."collections"("id","owner_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_current_question_id_collection_id_questions_fk" FOREIGN KEY ("current_question_id","collection_id") REFERENCES "public"."questions"("id","collection_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "collections_owner_id_idx" ON "collections" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "participants_session_id_idx" ON "participants" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "questions_collection_id_position_idx" ON "questions" USING btree ("collection_id","position");--> statement-breakpoint
CREATE INDEX "responses_participant_id_idx" ON "responses" USING btree ("participant_id");--> statement-breakpoint
CREATE INDEX "responses_question_id_idx" ON "responses" USING btree ("question_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sessions_join_code_not_ended_unique" ON "sessions" USING btree ("join_code") WHERE "sessions"."status" <> 'ended';--> statement-breakpoint
CREATE INDEX "sessions_owner_id_idx" ON "sessions" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "sessions_collection_id_idx" ON "sessions" USING btree ("collection_id");--> statement-breakpoint
CREATE INDEX "sessions_current_question_id_idx" ON "sessions" USING btree ("current_question_id");--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_lower_unique" ON "users" USING btree (lower("email"));