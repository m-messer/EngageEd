import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { and, eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import {
	collections,
	databaseNow,
	participants,
	questions,
	schema,
	sessionQuestions,
	sessions,
	users,
} from "@engageed/db";
import { type QuestionResultsEnvelope as QuestionResults, sessionInstructorRoom } from "@engageed/shared";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../../api/tests/support/services";
import { insertPinnedResponse, pinHead } from "../../../api/tests/support/pins";
import { createResultsDatabase, createResultsProcessor, type ResultsCounters } from "../../src/results";

// Acceptance tests for F16 "short answers", slice 2 (shared), on the
// worker's side of criteria 4 and 5: the results tally of a short answer
// question groups the stored answers by their normalised text with the type's
// summariser, so the session:results it pushes to the instructor room carries
// the groups, largest first, each marked as accepted or not. The type has no
// checker, so the tally reads no stored check and no answer group. The
// processor runs over the real createResultsDatabase on a live Postgres
// seeded with Drizzle; its counters and emitter are stand-ins. Skipped when
// Postgres does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("short answer results tally (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

const TYPE = "io.github.m-messer.engageed.short-answer";

type Room = { ownerId: string; collectionId: string; questionId: string; sessionId: string; versionId: string };

describe.skipIf(!reachable)("the results tally of a short answer question against a live Postgres", () => {
	let testDatabase: { url: string; drop: () => Promise<void> };
	let pool: Pool;
	let db: NodePgDatabase<typeof schema>;

	beforeAll(async () => {
		testDatabase = await createMigratedTestDatabase(resolved.url ?? "");
		pool = new Pool({ connectionString: testDatabase.url });
		pool.on("error", () => undefined);
		db = drizzle(pool, { schema });
	});

	afterAll(async () => {
		await pool?.end().catch(() => undefined);
		await testDatabase?.drop();
	});

	beforeEach(async () => {
		// Everything else belongs to an instructor and goes with them.
		await db.delete(users);
	});

	/** A live session of a new collection whose one short answer question, with `content`, is open and pinned. */
	async function shortAnswerRoom(content: object): Promise<Room> {
		const [{ id: ownerId }] = await db
			.insert(users)
			.values({
				oidcIssuer: "https://idp.example.test",
				oidcSubject: randomUUID(),
				email: `${randomUUID()}@example.org`,
				displayName: "Ada",
			})
			.returning({ id: users.id });
		const [{ id: collectionId }] = await db
			.insert(collections)
			.values({ ownerId, title: "Geography" })
			.returning({ id: collections.id });
		const [{ id: questionId }] = await db
			.insert(questions)
			.values({ collectionId, type: TYPE, position: 0, prompt: "Capital of France?", content })
			.returning({ id: questions.id });
		const [{ id: sessionId }] = await db
			.insert(sessions)
			.values({
				ownerId,
				collectionId,
				joinCode: randomUUID().split("-").join("").slice(0, 8).toUpperCase(),
				status: "live",
				startedAt: databaseNow(),
				currentQuestionId: questionId,
			})
			.returning({ id: sessions.id });
		await pinHead(db, sessionId, questionId);
		const [pin] = await db
			.select({ versionId: sessionQuestions.questionVersionId })
			.from(sessionQuestions)
			.where(and(eq(sessionQuestions.sessionId, sessionId), eq(sessionQuestions.questionId, questionId)));
		return { ownerId, collectionId, questionId, sessionId, versionId: pin.versionId };
	}

	/** A new participant's typed answer. */
	async function addAnswer(room: Room, text: string) {
		const [{ id: participantId }] = await db
			.insert(participants)
			.values({ sessionId: room.sessionId, displayName: "Student" })
			.returning({ id: participants.id });
		await insertPinnedResponse(db, { ...room, participantId, answer: { type: TYPE, text } });
	}

	/** Runs one results job for the room at `seq`; what it emitted. */
	async function tally(room: Room, seq: number) {
		const counters: ResultsCounters = {
			done: async () => 0,
			seq: async () => seq,
			markDone: async () => undefined,
			resetDone: async () => undefined,
		};
		const pushes: { room: string; event: string; results: QuestionResults }[] = [];
		const process = createResultsProcessor({
			db: createResultsDatabase(pool),
			counters,
			emit: (target, event, results) => pushes.push({ room: target, event, results }),
			log: () => undefined,
		});
		await process({ sessionId: room.sessionId, questionId: room.questionId, seq });
		return pushes;
	}

	const content = (overrides: object = {}) => ({
		acceptedAnswers: ["Paris"],
		caseSensitive: false,
		ignoreAccents: false,
		maxGroups: 10,
		...overrides,
	});

	it("pushes the groups by normalised text, largest first, with Paris, paris and PARIS. together and accepted", async () => {
		const room = await shortAnswerRoom(content());
		for (const text of ["Paris", " paris ", "PARIS.", "Lyon", "Lyon", "Nice"]) {
			await addAnswer(room, text);
		}

		const pushes = await tally(room, 6);

		expect(pushes).toHaveLength(1);
		expect(pushes[0].room).toBe(sessionInstructorRoom(room.sessionId));
		expect(pushes[0].event).toBe("session:results");
		expect(pushes[0].results).toEqual({
			sessionId: room.sessionId,
			questionId: room.questionId,
			version: 6,
			type: TYPE,
			responseCount: 6,
			groups: [
				{ text: "Paris", count: 3, correct: true },
				{ text: "Lyon", count: 2, correct: false },
				{ text: "Nice", count: 1, correct: false },
			],
			otherCount: 0,
		});
	});

	it("keeps case apart when the pinned version says case matters", async () => {
		const room = await shortAnswerRoom(content({ caseSensitive: true }));
		await addAnswer(room, "Paris");
		await addAnswer(room, "paris");
		await addAnswer(room, "Paris");

		const pushes = await tally(room, 3);

		expect(pushes[0].results).toMatchObject({
			type: TYPE,
			responseCount: 3,
			groups: [
				{ text: "Paris", count: 2, correct: true },
				{ text: "paris", count: 1, correct: false },
			],
		});
	});

	it("pushes no groups for a question nobody has answered", async () => {
		const room = await shortAnswerRoom(content());

		const pushes = await tally(room, 1);

		expect(pushes.map(({ results }) => results)).toEqual([
			{ sessionId: room.sessionId, questionId: room.questionId, version: 1, type: TYPE, responseCount: 0, groups: [], otherCount: 0 },
		]);
	});

	it("marks no group accepted for a poll", async () => {
		const room = await shortAnswerRoom(content({ acceptedAnswers: [] }));
		await addAnswer(room, "Paris");
		await addAnswer(room, "paris");

		const pushes = await tally(room, 2);

		expect(pushes[0].results).toMatchObject({ groups: [{ text: "Paris", count: 2, correct: false }] });
	});
});
