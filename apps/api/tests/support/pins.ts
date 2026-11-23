import { and, eq, max } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { questions, questionVersions, responses, type schema, sessionQuestions, sessions } from "@engageed/db";

/*
 * F10 "question versions" (ADR-010): every response names the version its
 * session pins for the question. These helpers write those rows through
 * Drizzle for tests that open a question or store a response directly rather
 * than through the API.
 *
 * Each runs several statements and opens no transaction of its own, so it
 * also works on a connection that is holding one. A caller that expects it to
 * fail runs it inside `db.transaction`, so that a version it made goes with
 * the refused row, as it would have with a single statement.
 */

type Database = NodePgDatabase<typeof schema>;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type PinsDatabase = Database | Transaction;

/**
 * Snapshots the question's head as its next version and returns the new
 * version with its collection; undefined when there is no such question.
 */
async function addHeadVersion(db: PinsDatabase, questionId: string) {
	const [head] = await db
		.select({ collectionId: questions.collectionId, type: questions.type, prompt: questions.prompt, content: questions.content })
		.from(questions)
		.where(eq(questions.id, questionId));
	if (!head) {
		return undefined;
	}
	const [latest] = await db
		.select({ number: max(questionVersions.number) })
		.from(questionVersions)
		.where(eq(questionVersions.questionId, questionId));
	const [made] = await db
		.insert(questionVersions)
		.values({ questionId, ...head, number: (latest?.number ?? 0) + 1 })
		.returning({ id: questionVersions.id, collectionId: questionVersions.collectionId });
	return made;
}

/**
 * Pins the question's head to the session as the question's next version,
 * as the session's first open of it would. For tests that open a question by
 * writing sessions.current_question_id directly.
 */
export async function pinHead(db: PinsDatabase, sessionId: string, questionId: string): Promise<void> {
	const made = await addHeadVersion(db, questionId);
	if (!made) {
		return;
	}
	await db
		.insert(sessionQuestions)
		.values({ sessionId, collectionId: made.collectionId, questionId, questionVersionId: made.id });
}

export type PinnedResponse = {
	sessionId: string;
	/** The collection the response claims; normally the session's. */
	collectionId: string;
	participantId: string;
	questionId: string;
	answer: unknown;
};

/**
 * Stores a response on the session's pin, as PUT /api/participants/me/response
 * would. When the session pins no version of the question yet, it pins the
 * question's head as a new version first, as the first open would. A question
 * of another collection is never pinned: its new version is named instead, so
 * the response's own keys refuse it. Returns the response's id.
 */
export async function insertPinnedResponse(db: PinsDatabase, response: PinnedResponse): Promise<string> {
	const { sessionId, questionId } = response;
	const [existing] = await db
		.select({ questionVersionId: sessionQuestions.questionVersionId })
		.from(sessionQuestions)
		.where(and(eq(sessionQuestions.sessionId, sessionId), eq(sessionQuestions.questionId, questionId)));
	let questionVersionId = existing?.questionVersionId;
	if (questionVersionId === undefined) {
		const made = await addHeadVersion(db, questionId);
		if (made) {
			const [session] = await db
				.select({ id: sessions.id })
				.from(sessions)
				.where(and(eq(sessions.id, sessionId), eq(sessions.collectionId, made.collectionId)));
			if (session) {
				await db
					.insert(sessionQuestions)
					.values({ sessionId, collectionId: made.collectionId, questionId, questionVersionId: made.id });
			}
			questionVersionId = made.id;
		}
	}
	const [stored] = await db
		.insert(responses)
		.values({
			sessionId,
			collectionId: response.collectionId,
			participantId: response.participantId,
			questionId,
			// Without a version the insert fails on the column's not-null check, as the statement it replaces did.
			questionVersionId: questionVersionId as string,
			answer: response.answer,
		})
		.returning({ id: responses.id });
	return stored.id;
}
