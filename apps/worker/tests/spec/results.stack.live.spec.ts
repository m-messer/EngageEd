import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { and, eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import {
	answerGroups,
	collections,
	databaseNow,
	participants,
	questions,
	responses,
	schema,
	sessionQuestions,
	sessions,
	users,
} from "@engageed/db";
import { stackResultsSchema } from "@engageed/plugin-stack";
import { type AnswerEvaluation, type QuestionResultsEnvelope as QuestionResults, sessionInstructorRoom } from "@engageed/shared";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../../api/tests/support/services";
import { insertPinnedResponse, pinHead } from "../../../api/tests/support/pins";
import { createResultsDatabase, createResultsProcessor, type ResultsCounters } from "../../src/results";

// Acceptance tests for F12 "maths input", slice 10 (stack-api), on the
// worker's side (ADR-013, "Results"): once the STACK type is in the
// question-type unions, the worker's tally treats a STACK question as it
// treats a maths expression one. It reads each answer's stored check and the
// question's answer groups, so the session:results it pushes to the
// instructor room carries `type: "io.github.m-messer.engageed.stack"`, the groups, Other, checking and
// could-not-check counts, and it never calls a checker. The processor runs
// over the real createResultsDatabase on a live Postgres seeded with
// Drizzle, as the API and the evaluate job leave it; its counters and
// emitter are stand-ins. Uses the API's live-spec services and variables
// (TEST_DATABASE_URL, REQUIRE_TEST_SERVICES); skipped when Postgres does not
// answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("STACK results tally (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

type Room = { ownerId: string; collectionId: string; questionId: string; sessionId: string; versionId: string };

describe.skipIf(!reachable)("the results tally of a STACK question against a live Postgres", () => {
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

	/** A live session of a new collection whose one STACK question, with `teacherAnswer` under FacForm, is open and pinned. */
	async function stackRoom(teacherAnswer: string, maxGroups = 10): Promise<Room> {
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
			.values({ ownerId, title: "Algebra" })
			.returning({ id: collections.id });
		const [{ id: questionId }] = await db
			.insert(questions)
			.values({
				collectionId,
				type: "io.github.m-messer.engageed.stack",
				position: 0,
				prompt: "Factorise $x^2-1$.",
				content: { teacherAnswer, answerTest: "FacForm", maxGroups },
			})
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
		const [pin] = await db
			.select({ versionId: sessionQuestions.questionVersionId })
			.from(sessionQuestions)
			.where(and(eq(sessionQuestions.sessionId, sessionId), eq(sessionQuestions.questionId, questionId)));
		return { ownerId, collectionId, questionId, sessionId, versionId: pin.versionId };
	}

	/** A new participant's answer, with the check the evaluate job stored (null: not checked yet). */
	async function addAnswer(room: Room, latex: string, evaluation: unknown) {
		const [{ id: participantId }] = await db
			.insert(participants)
			.values({ sessionId: room.sessionId, displayName: "Student" })
			.returning({ id: participants.id });
		const responseId = await insertPinnedResponse(db, { ...room, participantId, answer: { type: "io.github.m-messer.engageed.stack", latex } });
		await db.update(responses).set({ answerRevision: 1, evaluation }).where(eq(responses.id, responseId));
	}

	/** The evaluate job's groups for the room, at positions 0, 1, ...; their ids in that order. */
	async function addGroups(room: Room, groups: { canonical: string; correct: boolean }[]) {
		const rows = await db
			.insert(answerGroups)
			.values(
				groups.map(({ canonical, correct }, position) => ({
					sessionId: room.sessionId,
					collectionId: room.collectionId,
					questionId: room.questionId,
					questionVersionId: room.versionId,
					position,
					canonical,
					correct,
				})),
			)
			.returning({ id: answerGroups.id, position: answerGroups.position });
		return rows.sort((left, right) => left.position - right.position).map(({ id }) => id);
	}

	/** Runs one results job for the room at `seq`, with counters that have pushed nothing yet; what it emitted and logged. */
	async function tally(room: Room, seq: number) {
		const counters: ResultsCounters = {
			done: async () => 0,
			seq: async () => seq,
			markDone: async () => undefined,
			resetDone: async () => undefined,
		};
		const pushes: { room: string; event: string; results: QuestionResults }[] = [];
		const logged: string[] = [];
		const process = createResultsProcessor({
			db: createResultsDatabase(pool),
			counters,
			emit: (target, event, results) => pushes.push({ room: target, event, results }),
			log: (message) => logged.push(message),
		});
		await process({ sessionId: room.sessionId, questionId: room.questionId, seq });
		return { pushes, logged };
	}

	const evaluated = (groupId: string | null, correct: boolean): AnswerEvaluation => ({
		status: "evaluated",
		correct,
		groupId,
		canonical: null,
	});

	it("pushes the groups with their counts, the largest first, and the Other, checking and could-not-check counts", async () => {
		const room = await stackRoom("(x-1)(x+1)");
		const [correctId, otherCorrectId, wrongId] = await addGroups(room, [
			{ canonical: "(x-1)(x+1)", correct: true },
			{ canonical: "(1-x)(-1-x)", correct: true },
			{ canonical: "x^2-1", correct: false },
		]);
		await addAnswer(room, "(x-1)(x+1)", evaluated(correctId, true));
		await addAnswer(room, "x^2-1", evaluated(wrongId, false));
		await addAnswer(room, "-1+x^2", evaluated(wrongId, false));
		await addAnswer(room, "x^2-1", evaluated(wrongId, false));
		await addAnswer(room, "(x-1)^2", evaluated(null, false));
		await addAnswer(room, "y", null);
		await addAnswer(room, "z", null);
		await addAnswer(room, "\\frac{", { status: "failed", reason: "rejected" });

		const { pushes } = await tally(room, 8);

		expect(pushes).toHaveLength(1);
		expect(pushes[0].room).toBe(sessionInstructorRoom(room.sessionId));
		expect(pushes[0].event).toBe("session:results");
		expect(stackResultsSchema.parse(pushes[0].results)).toEqual({
			sessionId: room.sessionId,
			questionId: room.questionId,
			version: 8,
			type: "io.github.m-messer.engageed.stack",
			responseCount: 8,
			groups: [
				{ id: wrongId, latex: "x^2-1", count: 3, correct: false },
				{ id: correctId, latex: "(x-1)(x+1)", count: 1, correct: true },
				{ id: otherCorrectId, latex: "(1-x)(-1-x)", count: 0, correct: true },
			],
			otherCount: 1,
			checkingCount: 2,
			uncheckedCount: 1,
		});
	});

	it("counts every answer as checking before any check is stored, with no groups yet", async () => {
		const room = await stackRoom("(x-1)(x+1)");
		await addAnswer(room, "(x-1)(x+1)", null);
		await addAnswer(room, "(x+1)(x-1)", null);

		const { pushes } = await tally(room, 2);

		expect(pushes.map(({ results }) => results)).toEqual([
			{
				sessionId: room.sessionId,
				questionId: room.questionId,
				version: 2,
				type: "io.github.m-messer.engageed.stack",
				responseCount: 2,
				groups: [],
				otherCount: 0,
				checkingCount: 2,
				uncheckedCount: 0,
			},
		]);
	});

	it("reads only the groups of this session's question, not another session's", async () => {
		const room = await stackRoom("(x-1)(x+1)");
		const [groupId] = await addGroups(room, [{ canonical: "(x-1)(x+1)", correct: true }]);
		await addAnswer(room, "(x-1)(x+1)", evaluated(groupId, true));
		// The same collection run again: end the first session, then start another with its own group.
		await db
			.update(sessions)
			.set({ status: "ended", endedAt: databaseNow(), currentQuestionId: null })
			.where(eq(sessions.id, room.sessionId));
		const [{ id: secondSessionId }] = await db
			.insert(sessions)
			.values({
				ownerId: room.ownerId,
				collectionId: room.collectionId,
				joinCode: randomUUID().replace(/[^A-Z0-9]/gi, "").slice(0, 8).toUpperCase(),
				status: "live",
				startedAt: databaseNow(),
				currentQuestionId: room.questionId,
			})
			.returning({ id: sessions.id });
		await pinHead(db, secondSessionId, room.questionId);
		const [pin] = await db
			.select({ versionId: sessionQuestions.questionVersionId })
			.from(sessionQuestions)
			.where(and(eq(sessionQuestions.sessionId, secondSessionId), eq(sessionQuestions.questionId, room.questionId)));
		const second: Room = { ...room, sessionId: secondSessionId, versionId: pin.versionId };
		await addGroups(second, [{ canonical: "(x+1)(x-1)", correct: true }]);

		const { pushes } = await tally(room, 1);

		expect(pushes, "the tally pushes the question's results").toHaveLength(1);
		expect(pushes[0].results).toMatchObject({
			type: "io.github.m-messer.engageed.stack",
			responseCount: 1,
			groups: [{ id: groupId, latex: "(x-1)(x+1)", count: 1, correct: true }],
		});
	});

	it("counts a stored check that no longer parses as could not check, and logs it without its value", async () => {
		const room = await stackRoom("(x-1)(x+1)");
		await addAnswer(room, "(x-1)(x+1)", { status: "evaluated", correct: "hunter2" });
		await addAnswer(room, "y", null);

		const { pushes, logged } = await tally(room, 2);

		expect(pushes, "the tally pushes the question's results").toHaveLength(1);
		expect(pushes[0].results).toMatchObject({ type: "io.github.m-messer.engageed.stack", responseCount: 2, checkingCount: 1, uncheckedCount: 1 });
		expect(JSON.stringify(logged)).not.toContain("hunter2");
	});
});
