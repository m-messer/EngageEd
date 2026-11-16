import { sql } from "drizzle-orm";
import {
	check,
	foreignKey,
	index,
	integer,
	jsonb,
	pgEnum,
	pgTable,
	text,
	timestamp,
	unique,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";

const id = () => uuid().primaryKey().defaultRandom();
const instant = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => instant("created_at").notNull().defaultNow();
// Set by the database on insert and by Drizzle on every update made through it.
const updatedAt = () =>
	instant("updated_at")
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date());

/** Instructors. Students never get a row here. */
export const users = pgTable(
	"users",
	{
		id: id(),
		email: text().notNull(),
		passwordHash: text("password_hash").notNull(),
		displayName: text("display_name").notNull(),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(table) => [
		// Case-insensitive uniqueness: look users up with lower(email) = lower($1).
		uniqueIndex("users_email_lower_unique").on(sql`lower(${table.email})`),
	],
);

export const collections = pgTable(
	"collections",
	{
		id: id(),
		ownerId: uuid("owner_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		title: text().notNull(),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(table) => [
		index("collections_owner_id_idx").on(table.ownerId),
		// Target of the composite foreign key that keeps sessions.owner_id honest.
		unique("collections_id_owner_id_unique").on(table.id, table.ownerId),
	],
);

/**
 * `type` is the discriminator of the question union in @engageed/shared and
 * `content` holds whatever that type needs (for MCQ: the options and which
 * are correct). The shared zod schema validates the pair, so a new question
 * type needs no table change.
 */
export const questions = pgTable(
	"questions",
	{
		id: id(),
		collectionId: uuid("collection_id")
			.notNull()
			.references(() => collections.id, { onDelete: "cascade" }),
		type: text().notNull(),
		position: integer().notNull(),
		prompt: text().notNull(),
		content: jsonb().notNull(),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(table) => [
		// Not unique, so questions can be reordered without a deferred constraint.
		index("questions_collection_id_position_idx").on(table.collectionId, table.position),
		check("questions_position_non_negative", sql`${table.position} >= 0`),
	],
);

export const sessionStatus = pgEnum("session_status", ["draft", "live", "ended"]);

/** A live run of a collection by its owner. */
export const sessions = pgTable(
	"sessions",
	{
		id: id(),
		ownerId: uuid("owner_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		collectionId: uuid("collection_id").notNull(),
		joinCode: text("join_code").notNull(),
		status: sessionStatus().notNull().default("draft"),
		// The question students can answer right now; null between questions.
		currentQuestionId: uuid("current_question_id").references(() => questions.id, {
			onDelete: "set null",
		}),
		startedAt: instant("started_at"),
		endedAt: instant("ended_at"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(table) => [
		// (collection_id, owner_id) must be a real collection of that owner, so a
		// session cannot run someone else's collection. NO ACTION: a collection
		// with session history cannot be deleted on its own, but deleting the
		// owner still works because the check runs after the cascades.
		foreignKey({
			name: "sessions_collection_id_owner_id_collections_fk",
			columns: [table.collectionId, table.ownerId],
			foreignColumns: [collections.id, collections.ownerId],
		}),
		unique("sessions_join_code_unique").on(table.joinCode),
		index("sessions_owner_id_idx").on(table.ownerId),
		index("sessions_collection_id_idx").on(table.collectionId),
		index("sessions_current_question_id_idx").on(table.currentQuestionId),
	],
);

/** An anonymous student in one session. No account and no email. */
export const participants = pgTable(
	"participants",
	{
		id: id(),
		sessionId: uuid("session_id")
			.notNull()
			.references(() => sessions.id, { onDelete: "cascade" }),
		displayName: text("display_name").notNull(),
		joinedAt: instant("joined_at").notNull().defaultNow(),
	},
	(table) => [
		index("participants_session_id_idx").on(table.sessionId),
		// Target of the composite foreign key that keeps responses.session_id honest.
		unique("participants_id_session_id_unique").on(table.id, table.sessionId),
	],
);

/** One answer per participant per question per session; resubmitting overwrites it. */
export const responses = pgTable(
	"responses",
	{
		id: id(),
		sessionId: uuid("session_id")
			.notNull()
			.references(() => sessions.id, { onDelete: "cascade" }),
		participantId: uuid("participant_id").notNull(),
		// NO ACTION: a question that has been answered cannot be deleted on its own.
		questionId: uuid("question_id")
			.notNull()
			.references(() => questions.id),
		answer: jsonb().notNull(),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(table) => [
		// (participant_id, session_id) must be a participant of that session.
		foreignKey({
			name: "responses_participant_id_session_id_participants_fk",
			columns: [table.participantId, table.sessionId],
			foreignColumns: [participants.id, participants.sessionId],
		}).onDelete("cascade"),
		// The upsert target, and the index for aggregating one question of a session.
		unique("responses_session_id_question_id_participant_id_unique").on(
			table.sessionId,
			table.questionId,
			table.participantId,
		),
		index("responses_participant_id_idx").on(table.participantId),
		index("responses_question_id_idx").on(table.questionId),
	],
);

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Collection = typeof collections.$inferSelect;
export type NewCollection = typeof collections.$inferInsert;
export type Question = typeof questions.$inferSelect;
export type NewQuestion = typeof questions.$inferInsert;
export type Session = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;
export type Participant = typeof participants.$inferSelect;
export type NewParticipant = typeof participants.$inferInsert;
export type Response = typeof responses.$inferSelect;
export type NewResponse = typeof responses.$inferInsert;
