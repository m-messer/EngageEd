import { sql } from "drizzle-orm";
import {
	type AnyPgColumn,
	boolean,
	check,
	customType,
	foreignKey,
	index,
	integer,
	jsonb,
	pgEnum,
	pgTable,
	primaryKey,
	text,
	timestamp,
	unique,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";
import { onUpdateUpdatedAt } from "./timestamps.js";

/**
 * The foreign key a collection's sessions hold on it. Deleting a collection
 * deletes its ended sessions first; one that has not ended makes the delete
 * fail on this key (or, as only a session can have responses or an open
 * question, on one of `COLLECTION_IN_USE_FKS`).
 */
export const SESSIONS_COLLECTION_FK = "sessions_collection_id_owner_id_collections_fk";

/** The foreign key a session's open question holds on it: deleting that question fails on it. */
export const SESSIONS_CURRENT_QUESTION_FK = "sessions_current_question_id_collection_id_questions_fk";

/** The foreign key each response holds on its question: deleting an answered question fails on it. */
export const RESPONSES_QUESTION_FK = "responses_question_id_collection_id_questions_fk";

/** The foreign key each response holds on its session's pin: an answer is only for the version its session pins. */
export const RESPONSES_SESSION_QUESTION_FK = "responses_session_question_version_fk";

const id = () => uuid().primaryKey().defaultRandom();
const instant = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => instant("created_at").notNull().defaultNow();
// Set by the database on insert, and on every update made through Drizzle to
// the database's clock, never earlier than before; see db/timestamps.ts. Raw
// SQL and explicit sets must use touchUpdatedAt.
const updatedAt = () =>
	instant("updated_at")
		.notNull()
		.defaultNow()
		.$onUpdate(onUpdateUpdatedAt);

/** Bytes, which Drizzle has no column of its own for. */
const bytes = customType<{ data: Uint8Array; driverData: Buffer }>({
	dataType: () => "bytea",
	toDriver: (value) => Buffer.from(value),
});

/** A check that the column holds between `min` and `max` characters. */
const lengthBetween = (name: string, column: AnyPgColumn, min: number, max: number) =>
	check(name, sql`char_length(${column}) between ${sql.raw(String(min))} and ${sql.raw(String(max))}`);

/**
 * Instructors, created on their first single sign-on. Students never get a
 * row here. An instructor is the identity provider's (issuer, subject) pair;
 * email and display name are copied from the ID token on every sign-in.
 */
export const users = pgTable(
	"users",
	{
		id: id(),
		oidcIssuer: text("oidc_issuer").notNull(),
		oidcSubject: text("oidc_subject").notNull(),
		email: text().notNull(),
		displayName: text("display_name").notNull(),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(table) => [
		// The sign-in upsert's conflict target.
		unique("users_oidc_issuer_oidc_subject_unique").on(table.oidcIssuer, table.oidcSubject),
		// Case-insensitive uniqueness, so one address is never two instructors.
		// Look users up with lower(email) = lower($1).
		uniqueIndex("users_email_lower_unique").on(sql`lower(${table.email})`),
		// 320 is the longest address RFC 5321 allows (64 + "@" + 255).
		lengthBetween("users_email_length", table.email, 1, 320),
		lengthBetween("users_display_name_length", table.displayName, 1, 80),
		// A subject is at most 255 ASCII characters (OpenID Connect Core 1.0, 2).
		lengthBetween("users_oidc_issuer_length", table.oidcIssuer, 1, 2048),
		lengthBetween("users_oidc_subject_length", table.oidcSubject, 1, 255),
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
		lengthBetween("collections_title_length", table.title, 1, 200),
	],
);

/**
 * `type` names the question type's plugin (ADR-015) and `content` holds
 * whatever that type needs (for a choice type: the options and which are
 * correct). The type's plugin validates the content, so a new question type
 * needs no table change.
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
		// The type's plugin's content version the content was stored at (ADR-015).
		// A read upgrades it to the plugin's current version and never writes it back.
		contentVersion: integer("content_version").notNull().default(1),
		// Shown to students once the answer is revealed; "" for none (ADR-011).
		explanation: text().notNull().default(""),
		// Whether closing the question reveals its answer. Not versioned (ADR-011).
		revealOnClose: boolean("reveal_on_close").notNull().default(false),
		// Null while the question is in its collection (ADR-010).
		deletedAt: instant("deleted_at"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(table) => [
		// Not unique, so questions can be reordered without a deferred constraint.
		index("questions_collection_id_position_idx").on(table.collectionId, table.position),
		check("questions_position_non_negative", sql`${table.position} >= 0`),
		// Target of the composite foreign keys from sessions and responses, which
		// only accept a question of the session's own collection.
		unique("questions_id_collection_id_unique").on(table.id, table.collectionId),
	],
);

/**
 * Immutable snapshots of a question (ADR-010): what a session showed and its
 * students answered. Made when a session first opens a question that has
 * changed since its latest version; nothing ever updates one.
 */
export const questionVersions = pgTable(
	"question_versions",
	{
		id: id(),
		questionId: uuid("question_id").notNull(),
		collectionId: uuid("collection_id").notNull(),
		// 1, 2, ... per question.
		number: integer().notNull(),
		type: text().notNull(),
		prompt: text().notNull(),
		content: jsonb().notNull(),
		// Copied from the head when the version is made (ADR-015).
		contentVersion: integer("content_version").notNull().default(1),
		explanation: text().notNull().default(""),
		createdAt: createdAt(),
	},
	(table) => [
		// A version goes with its question, and so with its collection.
		foreignKey({
			name: "question_versions_question_fk",
			columns: [table.questionId, table.collectionId],
			foreignColumns: [questions.id, questions.collectionId],
		}).onDelete("cascade"),
		unique("question_versions_question_id_number_unique").on(table.questionId, table.number),
		// Target of the foreign key that keeps a pin's version a version of its question.
		unique("question_versions_id_question_id_collection_id_unique").on(table.id, table.questionId, table.collectionId),
		check("question_versions_number_positive", sql`${table.number} >= 1`),
	],
);

export const sessionStatus = pgEnum("session_status", ["draft", "live", "ended"]);

/**
 * A live run of a collection by its owner.
 *
 * Join codes are case-insensitive: they are stored upper-case, so normalise
 * what a student types with toUpperCase() before looking one up. A code is
 * unique only among sessions that have not ended, so codes can be reused.
 */
export const sessions = pgTable(
	"sessions",
	{
		id: id(),
		ownerId: uuid("owner_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		collectionId: uuid("collection_id").notNull(),
		joinCode: text("join_code").notNull(),
		status: sessionStatus().notNull().default("live"),
		// The question students can answer right now; null between questions.
		// It must belong to the session's collection: see the foreign key below.
		currentQuestionId: uuid("current_question_id"),
		// Where the question on screen is (ADR-011): closed, it stays on screen
		// and takes no answers; revealed, students get feedback on it.
		questionClosed: boolean("question_closed").notNull().default(false),
		answerRevealed: boolean("answer_revealed").notNull().default(false),
		// Whether the session's projectors show the class's results of the
		// question on screen (ADR-017); cleared whenever that question changes.
		resultsShown: boolean("results_shown").notNull().default(false),
		// Audience questions (F18): whether the instructor has switched Q&A on,
		// and how many questions each student may ask a minute.
		qaEnabled: boolean("qa_enabled").notNull().default(false),
		qaPerMinute: integer("qa_per_minute").notNull().default(5),
		startedAt: instant("started_at"),
		endedAt: instant("ended_at"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(table) => [
		// (collection_id, owner_id) must be a real collection of that owner, so a
		// session cannot run someone else's collection. NO ACTION: a collection
		// cannot be deleted while a session references it, so the collection
		// store deletes the ended ones first and a live one refuses the delete;
		// deleting the owner still works because the check runs after the cascades.
		foreignKey({
			name: SESSIONS_COLLECTION_FK,
			columns: [table.collectionId, table.ownerId],
			foreignColumns: [collections.id, collections.ownerId],
		}),
		// (current_question_id, collection_id) must be a question of the session's
		// own collection. Matching is SIMPLE, so a null current_question_id
		// passes. NO ACTION, because SET NULL on a composite key would also null
		// collection_id and drizzle-kit cannot generate the column-list form
		// (SET NULL (current_question_id)). So deleting the question that is open
		// in a session is refused; deleting the owner still works, as above.
		// The store clears current_question_id when the screen is cleared and
		// when a session ends, so that question can be edited or deleted afterwards.
		foreignKey({
			name: SESSIONS_CURRENT_QUESTION_FK,
			columns: [table.currentQuestionId, table.collectionId],
			foreignColumns: [questions.id, questions.collectionId],
		}),
		// Target of the composite foreign key that ties responses to the
		// session's collection.
		unique("sessions_id_collection_id_unique").on(table.id, table.collectionId),
		// At most one session of a collection that has not ended: starting one
		// while another is live is decided by this index (ON CONFLICT), never by
		// a check first, so two racing starts cannot both create one.
		uniqueIndex("sessions_collection_id_not_ended_unique")
			.on(table.collectionId)
			.where(sql`${table.status} <> 'ended'`),
		uniqueIndex("sessions_join_code_not_ended_unique")
			.on(table.joinCode)
			.where(sql`${table.status} <> 'ended'`),
		check("sessions_join_code_upper_case", sql`${table.joinCode} = upper(${table.joinCode})`),
		lengthBetween("sessions_join_code_length", table.joinCode, 4, 12),
		// A question can be closed only while one is on screen, and its answer
		// revealed only while it is closed (ADR-011).
		check("sessions_question_closed_on_screen", sql`not ${table.questionClosed} or ${table.currentQuestionId} is not null`),
		check("sessions_answer_revealed_closed", sql`not ${table.answerRevealed} or ${table.questionClosed}`),
		check("sessions_qa_per_minute_range", sql`${table.qaPerMinute} between 1 and 30`),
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
		lengthBetween("participants_display_name_length", table.displayName, 1, 80),
	],
);

/**
 * A projector paired with a live session by a single-use code (ADR-017). Its
 * presenter token names the row, and every use of the token reads it, so
 * setting `revoked_at` disconnects the projector and deleting the session
 * removes it.
 */
export const sessionPresenters = pgTable(
	"session_presenters",
	{
		id: id(),
		sessionId: uuid("session_id")
			.notNull()
			.references(() => sessions.id, { onDelete: "cascade" }),
		createdAt: createdAt(),
		revokedAt: instant("revoked_at"),
	},
	(table) => [index("session_presenters_session_id_idx").on(table.sessionId)],
);

/**
 * The version of a question a session shows (ADR-010): one per session and
 * question, written when the session first opens the question and moved
 * forward on a reopen only while nobody in the session has answered it.
 */
export const sessionQuestions = pgTable(
	"session_questions",
	{
		sessionId: uuid("session_id").notNull(),
		// The session's collection, copied in so the keys can require the
		// version to be of a question of that collection.
		collectionId: uuid("collection_id").notNull(),
		questionId: uuid("question_id").notNull(),
		questionVersionId: uuid("question_version_id").notNull(),
		// When the session first showed the question, as a sort key: greater
		// for each question it shows after another, set once and never moved,
		// so later edits, reorders and deletes leave a past session's order as
		// it was. Rows stored before it hold 0.
		shownSequence: integer("shown_sequence").notNull().default(0),
		// The question's place in its collection when the session first
		// showed it, kept for the same reason. Rows stored before it hold 0.
		positionWhenShown: integer("position_when_shown").notNull().default(0),
	},
	(table) => [
		foreignKey({
			name: "session_questions_session_fk",
			columns: [table.sessionId, table.collectionId],
			foreignColumns: [sessions.id, sessions.collectionId],
		}).onDelete("cascade"),
		// The version must be one of the question's, in the session's
		// collection. Cascading, so a question that was shown but never
		// answered can still be deleted; an answered one is held by the
		// responses' keys.
		foreignKey({
			name: "session_questions_question_version_fk",
			columns: [table.questionVersionId, table.questionId, table.collectionId],
			foreignColumns: [questionVersions.id, questionVersions.questionId, questionVersions.collectionId],
		}).onDelete("cascade"),
		primaryKey({ name: "session_questions_pk", columns: [table.sessionId, table.questionId] }),
		// Target of the foreign key from responses.
		unique("session_questions_session_question_version_unique").on(table.sessionId, table.questionId, table.questionVersionId),
		index("session_questions_question_version_id_idx").on(table.questionVersionId),
	],
);

/**
 * One answer per participant per question per session; resubmitting overwrites it.
 * `collection_id` is the session's collection, copied in so that the foreign
 * keys can require the question to belong to it.
 */
export const responses = pgTable(
	"responses",
	{
		id: id(),
		sessionId: uuid("session_id").notNull(),
		collectionId: uuid("collection_id").notNull(),
		participantId: uuid("participant_id").notNull(),
		questionId: uuid("question_id").notNull(),
		// The version its session pins for the question (ADR-010).
		questionVersionId: uuid("question_version_id").notNull(),
		answer: jsonb().notNull(),
		// The worker's check of the answer (ADR-013): null until it is checked, and always for a type without a checker.
		evaluation: jsonb(),
		// Bumped by every answer write, so a check of an older answer is never stored over a newer one (ADR-013).
		answerRevision: integer("answer_revision").notNull().default(0),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(table) => [
		// (session_id, collection_id) must be the session and its collection.
		foreignKey({
			name: "responses_session_id_collection_id_sessions_fk",
			columns: [table.sessionId, table.collectionId],
			foreignColumns: [sessions.id, sessions.collectionId],
		}).onDelete("cascade"),
		// (question_id, collection_id) must be a question of that collection.
		// NO ACTION: a question that has been answered cannot be deleted on its own.
		foreignKey({
			name: RESPONSES_QUESTION_FK,
			columns: [table.questionId, table.collectionId],
			foreignColumns: [questions.id, questions.collectionId],
		}),
		// The version must be the one the session pins for the question. NO
		// ACTION: a pin is never moved or removed from under an answer.
		foreignKey({
			name: RESPONSES_SESSION_QUESTION_FK,
			columns: [table.sessionId, table.questionId, table.questionVersionId],
			foreignColumns: [sessionQuestions.sessionId, sessionQuestions.questionId, sessionQuestions.questionVersionId],
		}),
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

/**
 * The groups of equivalent answers to a question in a session (ADR-013),
 * which the worker fills as it checks answers: the references first, as
 * correct groups, then each answer equivalent to none of them at the next
 * position, with its own LaTeX and its check's verdict. A group belongs to
 * the version its session pins, and goes with the session.
 */
export const answerGroups = pgTable(
	"answer_groups",
	{
		id: id(),
		sessionId: uuid("session_id").notNull(),
		// The session's collection, copied in as for responses.
		collectionId: uuid("collection_id").notNull(),
		questionId: uuid("question_id").notNull(),
		questionVersionId: uuid("question_version_id").notNull(),
		position: integer().notNull(),
		// The representative answer every member was found equivalent to, in the type's own notation (ADR-015).
		canonical: text().notNull(),
		correct: boolean().notNull(),
		createdAt: createdAt(),
	},
	(table) => [
		// (session_id, collection_id) must be the session and its collection.
		foreignKey({
			name: "answer_groups_session_id_collection_id_sessions_fk",
			columns: [table.sessionId, table.collectionId],
			foreignColumns: [sessions.id, sessions.collectionId],
		}).onDelete("cascade"),
		// The version must be the one the session pins for the question.
		foreignKey({
			name: "answer_groups_session_question_version_fk",
			columns: [table.sessionId, table.questionId, table.questionVersionId],
			foreignColumns: [sessionQuestions.sessionId, sessionQuestions.questionId, sessionQuestions.questionVersionId],
		}).onDelete("cascade"),
		// The target of the worker's optimistic insert: one group per position.
		unique("answer_groups_session_id_question_id_position_unique").on(table.sessionId, table.questionId, table.position),
		// MAX_ANSWER_GROUPS in @engageed/shared is 50.
		check("answer_groups_position_range", sql`${table.position} between 0 and 49`),
	],
);

/**
 * Audience questions (F18): what students ask the instructor during a live
 * session, one row each. Withdrawing one deletes its row, so every row counts
 * towards the session's limit. A row goes with its participant and with its
 * session.
 */
export const audienceQuestions = pgTable(
	"audience_questions",
	{
		id: id(),
		sessionId: uuid("session_id")
			.notNull()
			.references(() => sessions.id, { onDelete: "cascade" }),
		participantId: uuid("participant_id").notNull(),
		// The Q&A slot it was asked in; null when it was asked while Q&A was switched on and no slot was open.
		questionId: uuid("question_id"),
		text: text().notNull(),
		// To the millisecond, so the time a student is told is the time stored, and the order the lists give.
		createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
	},
	(table) => [
		// (participant_id, session_id) must be a participant of that session.
		foreignKey({
			name: "audience_questions_participant_id_session_id_participants_fk",
			columns: [table.participantId, table.sessionId],
			foreignColumns: [participants.id, participants.sessionId],
		}).onDelete("cascade"),
		// (session_id, question_id) must be a question the session showed: the
		// Q&A slot it was asked in. A null question_id passes. NO ACTION: a pin
		// is never removed from under a question, and a slot with questions is
		// pinned, so deleting it hides it (ADR-010) and keeps them.
		foreignKey({
			name: "audience_questions_session_id_question_id_session_questions_fk",
			columns: [table.sessionId, table.questionId],
			foreignColumns: [sessionQuestions.sessionId, sessionQuestions.questionId],
		}),
		// A session's questions in the order they were asked, and how many it holds.
		index("audience_questions_session_id_created_at_id_idx").on(table.sessionId, table.createdAt, table.id),
		// For deleting a participant's questions with them, and listing a student's own.
		index("audience_questions_participant_id_idx").on(table.participantId),
		// QA_QUESTION_MAX_LENGTH in @engageed/shared is 200; apps/api/tests/spec/db/qa-schema.spec.ts holds them together.
		lengthBetween("audience_questions_text_length", table.text, 1, 200),
	],
);

/**
 * The plugins installed while EngageEd runs (ADR-016), one row for each. The
 * bundled plugins are part of the build and never have one.
 */
export const plugins = pgTable(
	"plugins",
	{
		// The plugin's id, which is its question type.
		id: text().primaryKey(),
		// The version every process runs. Its row is written in the same
		// transaction; a foreign key each way would let neither be first.
		activeVersion: text("active_version").notNull(),
		// Turned off, a plugin keeps its rows and its questions are unavailable.
		enabled: boolean().notNull().default(true),
		// Its checker's settings from the plugins command, by the keys its
		// options declare (ADR-016). Kept with the plugin, not a version, so an
		// upgrade keeps them. A value may be a secret: nothing prints them.
		checkerSettings: jsonb("checker_settings").$type<Record<string, string>>().notNull().default({}),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(table) => [
		// PLUGIN_ID_MAX_LENGTH in @engageed/plugin-sdk is 120.
		lengthBetween("plugins_id_length", table.id, 1, 120),
	],
);

/**
 * Every version of an installed plugin that was ever active, with the archive
 * it came in. Nothing ever updates a row: a browser that opened a page before
 * an upgrade still fetches the old version's files.
 */
export const pluginVersions = pgTable(
	"plugin_versions",
	{
		pluginId: text("plugin_id")
			.notNull()
			.references(() => plugins.id, { onDelete: "cascade" }),
		version: text().notNull(),
		archive: bytes().notNull(),
		// The SHA-256 of the archive's signed text, in lower-case hexadecimal.
		// Two archives hold the same files when these are equal, however each
		// was compressed.
		signedTextSha256: text("signed_text_sha256").notNull(),
		installedAt: instant("installed_at").notNull().defaultNow(),
	},
	(table) => [
		primaryKey({ name: "plugin_versions_pk", columns: [table.pluginId, table.version] }),
		lengthBetween("plugin_versions_signed_text_sha256_length", table.signedTextSha256, 64, 64),
	],
);

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Collection = typeof collections.$inferSelect;
export type NewCollection = typeof collections.$inferInsert;
export type Question = typeof questions.$inferSelect;
export type NewQuestion = typeof questions.$inferInsert;
export type QuestionVersion = typeof questionVersions.$inferSelect;
export type NewQuestionVersion = typeof questionVersions.$inferInsert;
export type SessionQuestion = typeof sessionQuestions.$inferSelect;
export type Session = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;
export type Participant = typeof participants.$inferSelect;
export type NewParticipant = typeof participants.$inferInsert;
export type Response = typeof responses.$inferSelect;
export type NewResponse = typeof responses.$inferInsert;
export type AnswerGroup = typeof answerGroups.$inferSelect;
export type NewAnswerGroup = typeof answerGroups.$inferInsert;
export type Plugin = typeof plugins.$inferSelect;
export type NewPlugin = typeof plugins.$inferInsert;
export type PluginVersion = typeof pluginVersions.$inferSelect;
export type NewPluginVersion = typeof pluginVersions.$inferInsert;
export type AudienceQuestion = typeof audienceQuestions.$inferSelect;
export type NewAudienceQuestion = typeof audienceQuestions.$inferInsert;
