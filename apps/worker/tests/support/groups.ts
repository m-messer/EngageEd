import * as database from "@engageed/db";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import type { EvaluateProcessorDeps } from "./evaluate";

/*
 * F12 "maths input", slice 4 (groups): the seams the grouping acceptance
 * tests need beyond slice 3's (tests/support/evaluate.ts), from ADR-013.
 *
 * - @engageed/db exports the Drizzle table `answerGroups` (`answer_groups`)
 *   with the columns named in AnswerGroupColumn below: `id`, `sessionId`,
 *   `collectionId` (the session's), `questionId`, `questionVersionId` (the
 *   version the session pins, with a composite foreign key to
 *   session_questions that cascades), `position` (0 to 49), `canonical` (renamed from `latex` by ADR-015),
 *   `correct` and `createdAt`, unique on (session, question, position). It
 *   is also in the `schema` object.
 * - createEvaluateProcessor (src/evaluate.ts) takes one more, optional,
 *   dependency, `maxAnswerGroups`: the most groups one question has in one
 *   session, seeds included, which defaults to MAX_ANSWER_GROUPS (50). The
 *   tests lower it so they need not make fifty groups each time.
 *
 * The table is looked up at run time rather than imported by name, so that
 * before it exists each test fails on what it checks instead of the whole
 * file failing to load.
 */

export type GroupingProcessorDeps = EvaluateProcessorDeps & { maxAnswerGroups?: number };

export type AnswerGroupColumn =
	| "id"
	| "sessionId"
	| "collectionId"
	| "questionId"
	| "questionVersionId"
	| "position"
	| "canonical"
	| "correct"
	| "createdAt";

export type AnswerGroupsTable = PgTable & Record<AnswerGroupColumn, AnyPgColumn>;

/** One stored answer group, as the tests read it back. */
export type StoredAnswerGroup = {
	id: string;
	sessionId: string;
	collectionId: string;
	questionId: string;
	questionVersionId: string;
	position: number;
	canonical: string;
	correct: boolean;
};

/** Drizzle's `answerGroups` table, or a failure that names it while @engageed/db has none. */
export function answerGroupsTable(): AnswerGroupsTable {
	const table = (database as unknown as Record<string, unknown>).answerGroups;
	if (table === undefined) {
		throw new Error("@engageed/db exports no answerGroups table yet");
	}
	return table as AnswerGroupsTable;
}
