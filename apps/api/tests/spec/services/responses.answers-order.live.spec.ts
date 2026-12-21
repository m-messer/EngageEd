import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { collections, databaseNow, participants, questions, responses, sessions, users } from "@engageed/db";
import { createServerRegistry } from "@engageed/plugin-sdk/server";
import { SHORT_TYPE, shortPlugin } from "@engageed/plugin-sdk/testing";
import { mcqServerPlugin } from "@engageed/plugins";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createResponseStore, type ResponseStore } from "../../../src/services/responses";
import { insertPinnedResponse, pinHead } from "../../support/pins";
import { createMigratedTestDatabase, postgresAnswers, resolveTestDatabaseUrl, servicesRequired } from "../../support/services";

// The results route's read gives a question's answers oldest first, and
// answers stored at the same instant by id, so a summariser that keeps the
// first spelling of equal answers tallies them the same way on every read,
// and the same way as the worker's push, which orders them alike.
//
// Creates and drops a throwaway database; skipped when Postgres does not
// answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("the results route's answer order (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

describe.skipIf(!reachable)("the results route's answer order against a live Postgres", () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let store: ResponseStore;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		store = createResponseStore(postgres.db, { registry: createServerRegistry([mcqServerPlugin, shortPlugin]) });
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	beforeEach(async () => {
		// Everything else belongs to an instructor and goes with them.
		await postgres.db.delete(users);
	});

	/** A live session of a new collection whose one short answer question is pinned, with a response for each text. */
	async function answeredQuestion(texts: string[]) {
		const [{ id: ownerId }] = await postgres.db
			.insert(users)
			.values({
				oidcIssuer: "https://idp.example.test",
				oidcSubject: randomUUID(),
				email: `${randomUUID()}@example.org`,
				displayName: "Ada",
			})
			.returning({ id: users.id });
		const [{ id: collectionId }] = await postgres.db
			.insert(collections)
			.values({ ownerId, title: "Order" })
			.returning({ id: collections.id });
		const [{ id: questionId }] = await postgres.db
			.insert(questions)
			.values({
				collectionId,
				type: SHORT_TYPE,
				position: 0,
				prompt: "Capital of France?",
				content: { answers: ["Paris"] },
				contentVersion: 2,
			})
			.returning({ id: questions.id });
		const [{ id: sessionId }] = await postgres.db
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
		await pinHead(postgres.db, sessionId, questionId);
		const responseIds: string[] = [];
		for (const [index, text] of texts.entries()) {
			const [{ id: participantId }] = await postgres.db
				.insert(participants)
				.values({ sessionId, displayName: `Student ${index}` })
				.returning({ id: participants.id });
			responseIds.push(
				await insertPinnedResponse(postgres.db, {
					sessionId,
					collectionId,
					participantId,
					questionId,
					answer: { type: SHORT_TYPE, text },
				}),
			);
		}
		return { ownerId, sessionId, questionId, responseIds };
	}

	it("orders answers by when they were stored, then by id", async () => {
		const texts = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth"];
		const answered = await answeredQuestion(texts);
		const textById = new Map(answered.responseIds.map((responseId, index) => [responseId, texts[index]]));
		const byIdDescending = [...answered.responseIds].sort().reverse();
		const sameInstant = new Date("2026-01-01T12:00:00.000Z");
		// Rewritten from the highest id down, so the rows lie on disk against
		// id order, and the last one rewritten is stored a minute before the rest.
		const earliest = byIdDescending[byIdDescending.length - 1 - 3];
		for (const responseId of byIdDescending.filter((candidate) => candidate !== earliest)) {
			await postgres.db.update(responses).set({ createdAt: sameInstant }).where(eq(responses.id, responseId));
		}
		await postgres.db
			.update(responses)
			.set({ createdAt: new Date(sameInstant.getTime() - 60_000) })
			.where(eq(responses.id, earliest));

		const { entries } = await store.answers(answered.ownerId, answered.sessionId, answered.questionId);

		const expectedIds = [earliest, ...[...answered.responseIds].sort().filter((candidate) => candidate !== earliest)];
		expect(entries.map((entry) => (entry.answer as unknown as { text: string }).text)).toEqual(
			expectedIds.map((responseId) => textById.get(responseId)),
		);
	});
});
