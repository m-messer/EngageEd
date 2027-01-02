import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { type schema } from "@engageed/db";

/*
 * F18 "Q&A", api-ask slice: the seams the acceptance tests build the API
 * from, and the audience questions table as far as the tests read and write
 * it. The implementation must export exactly these names:
 *
 * In apps/api/src/services/qa.ts, a function createQaStore taking the
 * Drizzle database and giving a store, opaque to the tests, of every
 * session's audience questions.
 *
 * The participants router takes that store as its option `qa`, and as its
 * option `events` an object whose toInstructors sends an event to a
 * session's instructor room, as the realtime's does; the tests pass the
 * replica's realtime. It serves POST, GET and DELETE /me/qa.
 *
 * The sessions router takes the same store as its option `qa` and serves
 * GET /:sessionId/qa.
 *
 * The store module is loaded dynamically so that, before it exists, each test
 * fails on the behaviour it checks rather than the whole file failing to
 * import.
 */

/** Opaque to the tests. */
export type QaStore = { readonly __qaStore?: never } | object;

export type QaSeams = {
	createQaStore(db: NodePgDatabase<typeof schema>): QaStore;
};

const loadErrors: Record<string, string> = {};

const STORE_PATH = "../../src/services/qa";

/** The F18 seams, or a stand-in store for one that does not exist yet, so the tests fail on behaviour. */
export async function loadQaSeams(): Promise<QaSeams> {
	let module: Record<string, unknown> = {};
	try {
		module = (await import(/* @vite-ignore */ STORE_PATH)) as Record<string, unknown>;
	} catch (error) {
		loadErrors[STORE_PATH] = String(error);
	}
	if (typeof module.createQaStore === "function") {
		return { createQaStore: module.createQaStore as QaSeams["createQaStore"] };
	}
	loadErrors[`${STORE_PATH}#createQaStore`] ??= `${STORE_PATH} does not export a function createQaStore`;
	return { createQaStore: () => ({}) };
}

export function qaSeamProblems(): string[] {
	return Object.entries(loadErrors).map(([where, why]) => `${where}: ${why}`);
}

/**
 * The audience_questions table, declared here only as far as the tests need
 * it, so they seed and inspect rows through Drizzle before the schema in
 * @engageed/db has it. Until the migration creates the table, every query of
 * it fails because the relation does not exist.
 */
export const audienceQuestionsTable = pgTable("audience_questions", {
	id: uuid("id").primaryKey().defaultRandom(),
	sessionId: uuid("session_id").notNull(),
	participantId: uuid("participant_id").notNull(),
	questionId: uuid("question_id"),
	text: text("text").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
