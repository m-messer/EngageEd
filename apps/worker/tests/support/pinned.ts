import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { collections, databaseNow, participants, questions, questionVersions, responses, type schema, sessions, users } from "@engageed/db";
import { insertPinnedResponse, pinHead } from "../../../api/tests/support/pins";

/*
 * F14 "freeze plugin contract v1", worker slice: a live session whose one
 * question, of any type, is pinned at a content version the test chooses,
 * with a response for each answer, written through Drizzle as the API would
 * write them. The API's pin helper snapshots the head at the column's
 * default version, so the version is set on the pinned row afterwards.
 */

export type PinnedQuestion = {
	sessionId: string;
	questionId: string;
	collectionId: string;
	questionVersionId: string;
	responseIds: string[];
};

/**
 * A live session of a new collection whose question has `type` and `content`
 * stored at `contentVersion`, pinned at that version, with one response at
 * revision 1 for each answer.
 */
export async function seedPinnedQuestion(
	db: NodePgDatabase<typeof schema>,
	{ type, contentVersion, content, answers }: { type: string; contentVersion: number; content: unknown; answers: unknown[] },
): Promise<PinnedQuestion> {
	const [{ id: ownerId }] = await db
		.insert(users)
		.values({
			oidcIssuer: "https://idp.example.test",
			oidcSubject: randomUUID(),
			email: `${randomUUID()}@example.org`,
			displayName: "Ada",
		})
		.returning({ id: users.id });
	const [{ id: collectionId }] = await db.insert(collections).values({ ownerId, title: "Plugins" }).returning({ id: collections.id });
	const [{ id: questionId }] = await db
		.insert(questions)
		.values({ collectionId, type, position: 0, prompt: "Capital of France?", content, contentVersion })
		.returning({ id: questions.id });
	const [{ id: sessionId }] = await db
		.insert(sessions)
		.values({
			ownerId,
			collectionId,
			joinCode: randomUUID().replace(/[^A-Z0-9]/gi, "").slice(0, 8).toUpperCase(),
			status: "live",
			startedAt: databaseNow(),
			currentQuestionId: questionId,
		})
		.returning({ id: sessions.id });
	await pinHead(db, sessionId, questionId);
	const [{ id: questionVersionId }] = await db
		.update(questionVersions)
		.set({ contentVersion })
		.where(eq(questionVersions.questionId, questionId))
		.returning({ id: questionVersions.id });
	const responseIds: string[] = [];
	for (const [index, answer] of answers.entries()) {
		const [{ id: participantId }] = await db
			.insert(participants)
			.values({ sessionId, displayName: `Student ${index}` })
			.returning({ id: participants.id });
		const responseId = await insertPinnedResponse(db, { sessionId, collectionId, participantId, questionId, answer });
		// The first answer is revision 1, as the API leaves it.
		await db.update(responses).set({ answerRevision: 1 }).where(eq(responses.id, responseId));
		responseIds.push(responseId);
	}
	return { sessionId, questionId, collectionId, questionVersionId, responseIds };
}
