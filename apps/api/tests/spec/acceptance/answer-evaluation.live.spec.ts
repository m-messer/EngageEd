import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
	collections,
	databaseNow,
	participants,
	questions,
	responses as responsesTable,
	sessions as sessionsTable,
	users,
} from "@engageed/db";
import { type AnswerEvaluation, QUESTION_CLOSED } from "@engageed/shared";
import { createParticipantsRouter } from "../../../src/routes/participants";
import type { EvaluateQueue } from "../../../src/services/evaluate-queue";
import { signParticipantToken } from "../../../src/services/participant-tokens";
import { createParticipantStore } from "../../../src/services/participants";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createResponseStore } from "../../../src/services/responses";
import type { ResultsQueue } from "../../../src/services/results-queue";
import { createMemoryRateLimiter, createTestApp } from "../../support/auth";
import { TEST_PARTICIPANT_TOKEN } from "../../support/participants";
import { pinHead } from "../../support/pins";
import { TEST_RESPONSE_LIMITS } from "../../support/responses";
import { createMigratedTestDatabase, postgresAnswers, resolveTestDatabaseUrl, servicesRequired } from "../../support/services";

// Acceptance tests for F12 "maths input", slice 3 (evaluate), criterion 4,
// on the API's side (ADR-013, amending ADR-009): every stored answer, a first
// answer or a replacement, clears its stored check and bumps its
// answer_revision in the same upsert, so a check of an older answer can never
// be stored against a newer one. Multiple choice has no checker, so its
// answers queue no check; the maths types reach the route in a later slice
// (maths-expression-api), which tests the job a checked answer queues.
//
// Drizzle's `responses.evaluation` and `responses.answerRevision` are the new
// columns. The router takes the evaluate producer as `evaluateQueue` (see
// tests/spec/services/evaluate-queue.spec.ts). Creates and drops a throwaway
// database; skipped when Postgres does not answer, unless
// REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("answer evaluation on submit (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

/** A column of `responses` that this slice adds, or a failure that names it while it does not exist. */
function newColumn(name: "evaluation" | "answerRevision"): AnyPgColumn {
	const column = (responsesTable as unknown as Record<string, AnyPgColumn | undefined>)[name];
	if (column === undefined) {
		throw new Error(`@engageed/db's responses table has no ${name} column yet`);
	}
	return column;
}

describe.skipIf(!reachable)("answer evaluation on submit, against a live Postgres", () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	const notified: [string, string][] = [];
	const enqueued: unknown[] = [];

	const resultsQueue: ResultsQueue = {
		async notify(sessionId, questionId) {
			notified.push([sessionId, questionId]);
		},
		version: async () => 0,
	};

	const evaluateQueue: EvaluateQueue = {
		async enqueue(job) {
			enqueued.push(job);
		},
	};

	function app() {
		const router = createParticipantsRouter({
			participants: createParticipantStore(postgres.db),
			limiter: createMemoryRateLimiter(),
			limits: { joinMaxPerIp: 1000, joinWindowSeconds: 60, ...TEST_RESPONSE_LIMITS },
			participantToken: TEST_PARTICIPANT_TOKEN,
			cookie: { secure: false },
			responses: createResponseStore(postgres.db),
			resultsQueue,
			evaluateQueue,
		});
		return createTestApp({ routers: [{ path: "/api/participants", router }] }).app;
	}

	/** A live session of a new collection with one open MCQ (its first option correct), and `participantCount` participants. */
	async function liveSession(participantCount: number) {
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
			.values({ ownerId, title: "Week 9" })
			.returning({ id: collections.id });
		const options = [0, 1, 2].map((index) => ({ id: randomUUID(), text: `Option ${index + 1}`, correct: index === 0 }));
		const [{ id: questionId }] = await postgres.db
			.insert(questions)
			.values({ collectionId, type: "io.github.m-messer.engageed.mcq", position: 0, prompt: "Which?", content: { allowMultiple: false, options } })
			.returning({ id: questions.id });
		const [{ id: sessionId }] = await postgres.db
			.insert(sessionsTable)
			.values({
				ownerId,
				collectionId,
				joinCode: randomUUID().replace(/[^A-Z0-9]/gi, "").slice(0, 8).toUpperCase(),
				status: "live",
				startedAt: databaseNow(),
				currentQuestionId: questionId,
			})
			.returning({ id: sessionsTable.id });
		await pinHead(postgres.db, sessionId, questionId);
		const cookies: string[] = [];
		const participantIds: string[] = [];
		for (let index = 0; index < participantCount; index++) {
			const [{ id: participantId }] = await postgres.db
				.insert(participants)
				.values({ sessionId, displayName: `Student ${index}` })
				.returning({ id: participants.id });
			participantIds.push(participantId);
			cookies.push(`engageed_participant=${signParticipantToken({ participantId, sessionId }, TEST_PARTICIPANT_TOKEN)}`);
		}
		const answer = (optionIndex: number) => ({ type: "io.github.m-messer.engageed.mcq", optionIds: [options[optionIndex].id] });
		return { sessionId, questionId, cookies, participantIds, answer };
	}

	const put = (cookie: string, questionId: string, answer: object) =>
		request(app()).put("/api/participants/me/response").set("Cookie", cookie).send({ questionId, answer });

	/** The participant's stored response: its answer, its stored check and its revision. */
	async function storedResponse(participantId: string) {
		const rows = await postgres.db
			.select({ answer: responsesTable.answer, evaluation: newColumn("evaluation"), revision: newColumn("answerRevision") })
			.from(responsesTable)
			.where(eq(responsesTable.participantId, participantId));
		expect(rows).toHaveLength(1);
		return rows[0] as { answer: unknown; evaluation: unknown; revision: unknown };
	}

	/** Writes a check onto the participant's response, as the worker would once it has checked the answer. */
	async function storeCheck(participantId: string, evaluation: AnswerEvaluation) {
		// Fails with the column's name while the column does not exist, rather than as an empty update.
		newColumn("evaluation");
		await postgres.db
			.update(responsesTable)
			.set({ evaluation } as Partial<typeof responsesTable.$inferInsert>)
			.where(eq(responsesTable.participantId, participantId));
	}

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	beforeEach(async () => {
		notified.length = 0;
		enqueued.length = 0;
		// Everything else belongs to an instructor and goes with them.
		await postgres.db.delete(users);
	});

	it("stores a first answer unchecked, at revision 1", async () => {
		const { questionId, cookies, participantIds, answer } = await liveSession(1);

		const res = await put(cookies[0], questionId, answer(0));

		expect(res.status, res.text).toBe(200);
		expect(await storedResponse(participantIds[0])).toEqual({ answer: answer(0), evaluation: null, revision: 1 });
	});

	it("bumps the revision by one each time the answer is sent, a resend of the same answer included", async () => {
		const { questionId, cookies, participantIds, answer } = await liveSession(1);

		await put(cookies[0], questionId, answer(0)).expect(200);
		await put(cookies[0], questionId, answer(1)).expect(200);
		await put(cookies[0], questionId, answer(1)).expect(200);

		expect(await storedResponse(participantIds[0])).toMatchObject({ answer: answer(1), revision: 3 });
	});

	it("clears a stored check when the answer is replaced, in the same write that bumps the revision", async () => {
		const { questionId, cookies, participantIds, answer } = await liveSession(1);
		await put(cookies[0], questionId, answer(0)).expect(200);
		await storeCheck(participantIds[0], { status: "evaluated", correct: true, groupId: null, canonical: "x" });

		const res = await put(cookies[0], questionId, answer(2));

		expect(res.status, res.text).toBe(200);
		expect(await storedResponse(participantIds[0])).toEqual({ answer: answer(2), evaluation: null, revision: 2 });
	});

	it("clears a failed check too, so the new answer shows as checking rather than could not check", async () => {
		const { questionId, cookies, participantIds, answer } = await liveSession(1);
		await put(cookies[0], questionId, answer(0)).expect(200);
		await storeCheck(participantIds[0], { status: "failed", reason: "unavailable" });

		await put(cookies[0], questionId, answer(0)).expect(200);

		expect(await storedResponse(participantIds[0])).toMatchObject({ evaluation: null, revision: 2 });
	});

	it("keeps each participant's revision to their own answer", async () => {
		const { questionId, cookies, participantIds, answer } = await liveSession(2);

		await put(cookies[0], questionId, answer(0)).expect(200);
		await put(cookies[0], questionId, answer(1)).expect(200);
		await put(cookies[1], questionId, answer(2)).expect(200);

		expect((await storedResponse(participantIds[0])).revision).toBe(2);
		expect((await storedResponse(participantIds[1])).revision).toBe(1);
	});

	it("leaves the revision and the stored check alone when an answer is refused: one that does not fit, or one to a closed question", async () => {
		const { sessionId, questionId, cookies, participantIds, answer } = await liveSession(1);
		await put(cookies[0], questionId, answer(0)).expect(200);
		const check: AnswerEvaluation = { status: "evaluated", correct: true, groupId: null, canonical: null };
		await storeCheck(participantIds[0], check);

		const unfit = await put(cookies[0], questionId, { type: "io.github.m-messer.engageed.mcq", optionIds: [randomUUID()] });
		await postgres.db.update(sessionsTable).set({ questionClosed: true }).where(eq(sessionsTable.id, sessionId));
		const closed = await put(cookies[0], questionId, answer(1));

		expect(unfit.status, unfit.text).toBe(400);
		expect([closed.status, closed.body]).toEqual([409, { error: QUESTION_CLOSED }]);
		expect(await storedResponse(participantIds[0])).toEqual({ answer: answer(0), evaluation: check, revision: 1 });
	});

	it("queues the tally for every multiple-choice answer and no check, since multiple choice has no checker", async () => {
		const { sessionId, questionId, cookies, answer } = await liveSession(1);

		await put(cookies[0], questionId, answer(0)).expect(200);
		await put(cookies[0], questionId, answer(1)).expect(200);

		expect(notified).toEqual([
			[sessionId, questionId],
			[sessionId, questionId],
		]);
		expect(enqueued).toEqual([]);
	});
});
