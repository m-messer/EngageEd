import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Response } from "supertest";
import type { Redis } from "ioredis";
import { z } from "zod";
import { and, asc, eq } from "drizzle-orm";
import {
	type AnswerEvaluation,
	collectionResponseSchema,
	currentQuestionResponseSchema,
	errorResponseSchema,
	type EvaluateJob,
	participantSessionResponseSchema,
	QUESTION_CLOSED,
	type Session,
	sessionResponseSchema,
} from "@engageed/shared";
import {
	answerGroups,
	collections as collectionsTable,
	questions as questionsTable,
	responses as responsesTable,
	sessionQuestions,
} from "@engageed/db";
import { stackContentSchema, stackQuestionSchema } from "@engageed/plugin-stack";
import { ANSWER_WRONG_TYPE } from "../../../src/services/responses";
import { SESSION_NOT_FOUND } from "../../../src/routes/sessions";
import { createParticipantsRouter } from "../../../src/routes/participants";
import { DependencyUnavailableError } from "../../../src/services/errors";
import type { EvaluateQueue } from "../../../src/services/evaluate-queue";
import { createParticipantStore } from "../../../src/services/participants";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createRedisRateLimiter } from "../../../src/services/rate-limit";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createResponseStore } from "../../../src/services/responses";
import { createResultsQueue } from "../../../src/services/results-queue";
import { createFakeOidc } from "../../support/auth";
import { recordedFacade, switchableFacade } from "../../support/checkers";
import { signIn, type SignedInInstructor } from "../../support/collections";
import {
	http,
	loadLiveSessionSeams,
	type LiveSessionSeams,
	quietPeriod,
	type Replica,
	startReplica,
	watcher,
	type Watcher,
} from "../../support/live-sessions";
import {
	loadParticipantSeams,
	PARTICIPANT_COOKIE_NAME,
	type ParticipantSeams,
	participantToken,
	TEST_PARTICIPANT_TOKEN,
} from "../../support/participants";
import { mathsExpressionInput, mcqInput, stackInput } from "../../support/questions";
import { createRecordingJobQueue, TEST_RESPONSE_LIMITS } from "../../support/responses";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// Acceptance tests for F12 "maths input", slice 10 (stack-api), against
// live Postgres and Valkey: a STACK question is stored, a student answers it
// with maths and never sees the teacher answer or the answer test, the
// answer is queued for the STACK checker, and the results route and
// /me/question read the stored checks and groups (ADR-013) and never call a
// checker, as for the maths expression type, with `type: "io.github.m-messer.engageed.stack"` and the
// teacher answer alone as the accepted answers in feedback.
//
// One API replica (`api`) as src/index.ts builds it: the questions router
// with the checker facade as `checkers` (the real facade over the fake
// checkers, tests/support/checkers.ts), the participants router with a
// recording evaluate queue, and the sessions router with the results route.
// A second replica (`sockets`) serves students' sockets; both share
// Socket.IO through the Redis adapter. The worker's part is simulated with
// Drizzle: its groups go in answer_groups and its checks in
// responses.evaluation. Skipped when Postgres or Valkey does not answer,
// unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("STACK API acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const BATCH_MS = 150;

/** The teacher answer the questions here are created with: never what a student types. */
const TEACHER_ANSWER = "(x-1)(x+1)";

/** The answer test the questions here are created with, which a student must never see. */
const ANSWER_TEST = "FacForm";

/** The prompt of the started question: it contains neither the teacher answer nor the answer test. */
const PROMPT = "Factorise $x^2-1$.";

const strictQuestion = stackQuestionSchema.extend({ content: stackContentSchema.strict() }).strict();
const strictQuestionResponse = z.object({ question: strictQuestion }).strict();

function expectJsonError(res: Response, status: number, message?: string) {
	expect(res.status, `body ${res.text}`).toBe(status);
	expect(res.type).toBe("application/json");
	expect(errorResponseSchema.strict().safeParse(res.body).success, `body ${res.text}`).toBe(true);
	if (message !== undefined) {
		expect(res.body.error).toBe(message);
	}
}

/** Status, type and body of a response, for proving two 404s are the same. */
const snapshot = (res: Response) => ({ status: res.status, type: res.type, body: res.text });

const stackAnswer = (latex: string) => ({ type: "io.github.m-messer.engageed.stack", latex });

describe.skipIf(!reachable)("STACK API acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance-stack:${randomBytes(4).toString("hex")}:`;
	const connections: Redis[] = [];
	const replicas: Replica[] = [];
	const watchers: Watcher[] = [];
	const sessionIds: string[] = [];
	const oidc = createFakeOidc();
	const jobs = createRecordingJobQueue();
	const enqueued: EvaluateJob[] = [];
	let evaluateFailing = false;
	const evaluateQueue: EvaluateQueue = {
		async enqueue(job) {
			if (evaluateFailing) {
				throw new DependencyUnavailableError("valkey");
			}
			enqueued.push(job);
		},
	};
	// Every save goes through this; a test brings the checker down by switching it.
	const working = recordedFacade();
	const checker = switchableFacade(working);
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let liveSeams: LiveSessionSeams;
	let participantSeams: ParticipantSeams;
	let redis: Redis;
	let api: Replica;
	let sockets: Replica;

	beforeAll(async () => {
		liveSeams = await loadLiveSessionSeams();
		participantSeams = await loadParticipantSeams();
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = createRequestRedisConnection(redisUrl, "acceptance-stack-check");
		connections.push(redis);

		const connection = createRequestRedisConnection(redisUrl, "acceptance-stack");
		connections.push(connection);
		const responses = createResponseStore(postgres.db);
		const resultsQueue = createResultsQueue(connection, jobs, { batchMs: BATCH_MS });
		const router = createParticipantsRouter({
			participants: createParticipantStore(postgres.db),
			limiter: createRedisRateLimiter(connection),
			limits: { joinMaxPerIp: 1000, joinWindowSeconds: 300, ...TEST_RESPONSE_LIMITS },
			participantToken: TEST_PARTICIPANT_TOKEN,
			cookie: { secure: false },
			keyPrefix,
			responses,
			resultsQueue,
			evaluateQueue,
		});
		api = await startReplica({
			postgres,
			redisUrl,
			keyPrefix,
			oidc,
			seams: liveSeams,
			connections,
			realtimeRedis: true,
			routers: [{ path: "/api/participants", router }],
			results: { responses, resultsQueue },
			checkers: checker.facade,
		});
		replicas.push(api);
		sockets = await startReplica({
			postgres,
			redisUrl,
			keyPrefix,
			oidc,
			seams: liveSeams,
			connections,
			realtimeRedis: true,
			participants: participantSeams,
		});
		replicas.push(sockets);
	});

	beforeEach(() => {
		enqueued.length = 0;
		jobs.jobs.length = 0;
		evaluateFailing = false;
		checker.use(working);
	});

	afterEach(() => {
		for (const held of watchers.splice(0)) {
			held.close();
		}
	});

	afterAll(async () => {
		await Promise.all(replicas.map((running) => running.close()));
		const keys = [
			...(await redis.keys(`${keyPrefix}*`)),
			...(await Promise.all(sessionIds.map((sessionId) => redis.keys(`engageed:results:${sessionId}:*`)))).flat(),
		];
		if (keys.length > 0) {
			await redis.del(...keys);
		}
		await Promise.all(connections.map((connection) => connection.quit().catch(() => undefined)));
		await postgres?.close();
		await database?.drop();
	});

	const instructor = (name: string) => signIn(api.app, oidc, name);

	const parsedSession = (res: Response, status = 200): Session => {
		expect(res.status, res.text).toBe(status);
		return sessionResponseSchema.parse(res.body).session;
	};

	const createCollection = async (who: SignedInInstructor, title = "Algebra") => {
		const res = await http(api).post("/api/collections").set("Cookie", who.cookie).send({ title }).expect(201);
		return collectionResponseSchema.parse(res.body).collection;
	};
	const createQuestion = (who: SignedInInstructor, collectionId: string, body: object) =>
		http(api).post(`/api/collections/${collectionId}/questions`).set("Cookie", who.cookie).send(body);
	const setCurrent = (who: SignedInInstructor, sessionId: string, questionId: string | null) =>
		http(api).put(`/api/sessions/${sessionId}/current-question`).set("Cookie", who.cookie).send({ questionId });
	const closeQuestion = (who: SignedInInstructor, sessionId: string, questionId: string) =>
		http(api).post(`/api/sessions/${sessionId}/close-question`).set("Cookie", who.cookie).send({ questionId });
	const setRevealed = (who: SignedInInstructor, sessionId: string, questionId: string, revealed = true) =>
		http(api).put(`/api/sessions/${sessionId}/answer-revealed`).set("Cookie", who.cookie).send({ questionId, revealed });
	const results = (who: SignedInInstructor, sessionId: string, questionId: string) =>
		http(api).get(`/api/sessions/${sessionId}/questions/${questionId}/results`).set("Cookie", who.cookie);
	const currentQuestion = (cookie: string) => http(api).get("/api/participants/me/question").set("Cookie", cookie);
	const respond = (cookie: string, body: unknown) =>
		http(api).put("/api/participants/me/response").set("Cookie", cookie).send(body as object);

	/**
	 * A live session of a new collection of `who`'s whose first question is a
	 * STACK question with TEACHER_ANSWER under ANSWER_TEST, open, whose second
	 * is an MCQ and whose third a maths expression question.
	 */
	async function started(who: SignedInInstructor, { explanation = "A difference of two squares." } = {}) {
		const collection = await createCollection(who);
		const created = await createQuestion(who, collection.id, stackInput(PROMPT, TEACHER_ANSWER, ANSWER_TEST, { explanation }));
		expect(created.status, created.text).toBe(201);
		const question = strictQuestionResponse.parse(created.body).question;
		const mcqRes = await createQuestion(who, collection.id, mcqInput("Which is a vector?", 2));
		expect(mcqRes.status, mcqRes.text).toBe(201);
		const mcq = mcqRes.body.question as { id: string; content: { options: { id: string }[] } };
		const mathsRes = await createQuestion(who, collection.id, mathsExpressionInput("Simplify $2\\left(x+1\\right)$.", ["2x+2"]));
		expect(mathsRes.status, mathsRes.text).toBe(201);
		const maths = mathsRes.body.question as { id: string };
		const startRes = await http(api).post(`/api/collections/${collection.id}/sessions`).set("Cookie", who.cookie).send({});
		const session = parsedSession(startRes, 201);
		sessionIds.push(session.id);
		parsedSession(await setCurrent(who, session.id, question.id));
		return { collection, question, mcq, maths, session };
	}

	/** Joins `session` as `name`; the participant's id and the cookie to send. */
	async function joined(session: Pick<Session, "joinCode">, name = "Sam") {
		const res = await http(api).post("/api/participants").send({ joinCode: session.joinCode, displayName: name });
		expect(res.status, res.text).toBe(201);
		const token = participantToken(res);
		expect(token).toBeDefined();
		const body = participantSessionResponseSchema.parse(res.body);
		return { participantId: body.participant.id, cookie: `${PARTICIPANT_COOKIE_NAME}=${token}` };
	}

	/** Answers with `latex` and expects 200. */
	async function answered(cookie: string, questionId: string, latex: string) {
		const res = await respond(cookie, { questionId, answer: stackAnswer(latex) });
		expect(res.status, res.text).toBe(200);
		return res;
	}

	/** What a participant's GET /me/question answers, strict to the contract. */
	async function shown(cookie: string) {
		const res = await currentQuestion(cookie);
		expect(res.status, res.text).toBe(200);
		return { body: currentQuestionResponseSchema.strict().parse(res.body), text: res.text };
	}

	/** Every stored response to the question, with its answer, check and revision. */
	const storedResponses = (questionId: string) =>
		postgres.db
			.select({
				id: responsesTable.id,
				participantId: responsesTable.participantId,
				answer: responsesTable.answer,
				evaluation: responsesTable.evaluation,
				revision: responsesTable.answerRevision,
			})
			.from(responsesTable)
			.where(eq(responsesTable.questionId, questionId))
			.orderBy(asc(responsesTable.createdAt));

	/** The participant's one stored response. */
	async function responseOf(participantId: string) {
		const rows = await postgres.db
			.select({ id: responsesTable.id, evaluation: responsesTable.evaluation, revision: responsesTable.answerRevision })
			.from(responsesTable)
			.where(eq(responsesTable.participantId, participantId));
		expect(rows).toHaveLength(1);
		return rows[0];
	}

	/** Stores a check on the participant's response, as the worker would. */
	async function storeCheck(participantId: string, evaluation: AnswerEvaluation) {
		await postgres.db.update(responsesTable).set({ evaluation }).where(eq(responsesTable.participantId, participantId));
	}

	/** Inserts the worker's answer groups for the question in the session, at positions 0, 1, ...; their ids. */
	async function seedGroups(sessionId: string, questionId: string, groups: { canonical: string; correct: boolean }[]) {
		const [pin] = await postgres.db
			.select({ collectionId: sessionQuestions.collectionId, versionId: sessionQuestions.questionVersionId })
			.from(sessionQuestions)
			.where(and(eq(sessionQuestions.sessionId, sessionId), eq(sessionQuestions.questionId, questionId)));
		expect(pin, "the session pins the question").toBeDefined();
		const rows = await postgres.db
			.insert(answerGroups)
			.values(
				groups.map(({ canonical, correct }, position) => ({
					sessionId,
					collectionId: pin.collectionId,
					questionId,
					questionVersionId: pin.versionId,
					position,
					canonical,
					correct,
				})),
			)
			.returning({ id: answerGroups.id, position: answerGroups.position });
		return rows.sort((left, right) => left.position - right.position).map(({ id }) => id);
	}

	/** Changes the question's editable head behind the session's back, so the pinned version and the head differ. */
	async function changeHead(questionId: string, teacherAnswer: string, explanation = "A newer explanation.") {
		await postgres.db
			.update(questionsTable)
			.set({ content: { teacherAnswer, answerTest: "AlgEquiv", maxGroups: 10 }, explanation })
			.where(eq(questionsTable.id, questionId));
	}

	describe("a STACK question is stored in Postgres", () => {
		it("stores the teacher answer, the answer test and 10 answer groups, and reads them back", async () => {
			const ada = await instructor("Ada");
			const collection = await createCollection(ada);

			const res = await createQuestion(ada, collection.id, stackInput("Factorise", TEACHER_ANSWER, ANSWER_TEST));

			expect(res.status, res.text).toBe(201);
			const { question } = strictQuestionResponse.parse(res.body);
			const [row] = await postgres.db
				.select({ type: questionsTable.type, content: questionsTable.content })
				.from(questionsTable)
				.where(eq(questionsTable.id, question.id));
			expect(row).toEqual({
				type: "io.github.m-messer.engageed.stack",
				content: { teacherAnswer: TEACHER_ANSWER, answerTest: ANSWER_TEST, maxGroups: 10 },
			});
			const back = await http(api).get(`/api/collections/${collection.id}/questions/${question.id}`).set("Cookie", ada.cookie);
			expect(strictQuestionResponse.parse(back.body).question).toEqual(question);
		});

		it("writes no row, and leaves the collection untouched, when the checker cannot read the teacher answer or is down", async () => {
			const ada = await instructor("Ada");
			const collection = await createCollection(ada);
			const [before] = await postgres.db
				.select({ updatedAt: collectionsTable.updatedAt })
				.from(collectionsTable)
				.where(eq(collectionsTable.id, collection.id));

			checker.use(recordedFacade({ unreadable: ["\\frac{1}{"] }));
			const unreadable = await createQuestion(ada, collection.id, stackInput("Factorise", "\\frac{1}{", "AlgEquiv"));
			checker.use(recordedFacade({ behaviour: { mode: "fail" } }));
			const down = await createQuestion(ada, collection.id, stackInput("Factorise", TEACHER_ANSWER, ANSWER_TEST));

			expectJsonError(unreadable, 400);
			expect(unreadable.body.error).toMatch(/teacher answer/i);
			expectJsonError(down, 503);
			const rows = await postgres.db.select({ id: questionsTable.id }).from(questionsTable).where(eq(questionsTable.collectionId, collection.id));
			expect(rows).toEqual([]);
			const [after] = await postgres.db
				.select({ updatedAt: collectionsTable.updatedAt })
				.from(collectionsTable)
				.where(eq(collectionsTable.id, collection.id));
			expect(after.updatedAt).toEqual(before.updatedAt);
		});

		it("refuses to replace the STACK question while it is on screen in the live session, leaving the head and the pin as they were", async () => {
			const ada = await instructor("Ada");
			const { collection, question } = await started(ada);

			const res = await http(api)
				.put(`/api/collections/${collection.id}/questions/${question.id}`)
				.set("Cookie", ada.cookie)
				.send(stackInput("Changed", "x", "AlgEquiv"));

			expect(res.status, res.text).toBe(409);
			const [row] = await postgres.db
				.select({ content: questionsTable.content })
				.from(questionsTable)
				.where(eq(questionsTable.id, question.id));
			expect(row.content).toEqual({ teacherAnswer: TEACHER_ANSWER, answerTest: ANSWER_TEST, maxGroups: 10 });
		});
	});

	describe("the student sees the prompt and a maths answer, never the teacher answer or the answer test", () => {
		it("shows the open question with empty content and no answer, and nothing that gives the teacher answer away", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);

			const { body, text } = await shown(sam.cookie);

			expect(body).toEqual({
				question: { id: question.id, type: "io.github.m-messer.engageed.stack", prompt: PROMPT, content: {} },
				phase: "open",
				answer: null,
				feedback: null,
			});
			expect(text).not.toContain(TEACHER_ANSWER);
			expect(text).not.toContain(ANSWER_TEST);
			expect(text).not.toContain("teacherAnswer");
			expect(text).not.toContain("answerTest");
			expect(text).not.toContain("maxGroups");
		});

		it("shows the participant their own answer, as stored, once they have sent it, with capital letters kept", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);

			const res = await answered(sam.cookie, question.id, "  (X-1)(X+1) ");

			expect(res.body).toEqual({ answer: stackAnswer("(X-1)(X+1)"), updatedAt: expect.any(String) });
			const { body, text } = await shown(sam.cookie);
			expect(body).toMatchObject({ phase: "open", answer: stackAnswer("(X-1)(X+1)"), feedback: null });
			expect(text).not.toContain(TEACHER_ANSWER);
			expect(text).not.toContain(ANSWER_TEST);
		});

		it("refuses an answer that is not maths LaTeX of at most 500 characters, storing and queuing nothing", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);
			const bodies: unknown[] = [
				{ questionId: question.id, answer: stackAnswer("x".repeat(501)) },
				{ questionId: question.id, answer: stackAnswer("x\u0000") },
				{ questionId: question.id, answer: stackAnswer("x\u0007+1") },
				{ questionId: question.id, answer: stackAnswer("x‮+1") },
				{ questionId: question.id, answer: stackAnswer("   ") },
				{ questionId: question.id, answer: { type: "io.github.m-messer.engageed.stack" } },
				{ questionId: question.id, answer: { type: "io.github.m-messer.engageed.stack", latex: 42 } },
				{ questionId: question.id, answer: { type: "io.github.m-messer.engageed.stack", latex: "x", correct: true } },
			];

			for (const body of bodies) {
				expectJsonError(await respond(sam.cookie, body), 400);
			}

			expect(await storedResponses(question.id)).toEqual([]);
			expect(enqueued).toEqual([]);
			expect(jobs.jobs).toEqual([]);
		});

		it("takes 500 characters, the longest answer", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);

			await answered(sam.cookie, question.id, "x".repeat(500));

			expect(await storedResponses(question.id)).toHaveLength(1);
		});

		it("refuses a maths expression or multiple-choice answer to the STACK question, and a STACK answer to either, with 400", async () => {
			const ada = await instructor("Ada");
			const { question, mcq, maths, session } = await started(ada);
			const sam = await joined(session);

			const mathsToStack = await respond(sam.cookie, {
				questionId: question.id,
				answer: { type: "io.github.m-messer.engageed.maths-expression", latex: TEACHER_ANSWER },
			});
			const mcqToStack = await respond(sam.cookie, { questionId: question.id, answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [randomUUID()] } });
			parsedSession(await setCurrent(ada, session.id, maths.id));
			const stackToMaths = await respond(sam.cookie, { questionId: maths.id, answer: stackAnswer("2x+2") });
			parsedSession(await setCurrent(ada, session.id, mcq.id));
			const stackToMcq = await respond(sam.cookie, { questionId: mcq.id, answer: stackAnswer("x") });

			expectJsonError(mathsToStack, 400, ANSWER_WRONG_TYPE);
			expectJsonError(mcqToStack, 400, ANSWER_WRONG_TYPE);
			expectJsonError(stackToMaths, 400, ANSWER_WRONG_TYPE);
			expectJsonError(stackToMcq, 400, ANSWER_WRONG_TYPE);
			expect(await storedResponses(question.id)).toEqual([]);
			expect(await storedResponses(maths.id)).toEqual([]);
			expect(await storedResponses(mcq.id)).toEqual([]);
			expect(enqueued).toEqual([]);
		});

		it("refuses an answer to the closed STACK question with 409, queuing no check", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);
			parsedSession(await closeQuestion(ada, session.id, question.id));

			const res = await respond(sam.cookie, { questionId: question.id, answer: stackAnswer("x") });

			expectJsonError(res, 409, QUESTION_CLOSED);
			expect(enqueued).toEqual([]);
		});

		it("refuses an answer to the STACK question once the session has ended, queuing no check", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);
			parsedSession(await http(api).post(`/api/sessions/${session.id}/end`).set("Cookie", ada.cookie).send({}));

			const res = await respond(sam.cookie, { questionId: question.id, answer: stackAnswer("x") });

			expectJsonError(res, 409, QUESTION_CLOSED);
			expect(await storedResponses(question.id)).toEqual([]);
			expect(enqueued).toEqual([]);
		});
	});

	describe("sending an answer stores it and queues it for the STACK checker", () => {
		it("stores the answer unchecked at revision 1, queues its tally and an evaluate job for that revision", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);

			await answered(sam.cookie, question.id, "(x+1)(x-1)");

			const [stored] = await storedResponses(question.id);
			expect(stored).toMatchObject({
				participantId: sam.participantId,
				answer: stackAnswer("(x+1)(x-1)"),
				evaluation: null,
				revision: 1,
			});
			expect(jobs.jobs.map(({ data }) => [data.sessionId, data.questionId])).toEqual([[session.id, question.id]]);
			expect(enqueued).toEqual([{ sessionId: session.id, questionId: question.id, responseId: stored.id, revision: 1 }]);
		});

		it("resets the check of a changed answer and queues a check of the new revision", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);
			await answered(sam.cookie, question.id, "(x+1)(x-1)");
			await storeCheck(sam.participantId, { status: "evaluated", correct: true, groupId: null, canonical: TEACHER_ANSWER });

			await answered(sam.cookie, question.id, "x^2-1");

			const stored = await responseOf(sam.participantId);
			expect(stored).toMatchObject({ evaluation: null, revision: 2 });
			expect(enqueued).toEqual([
				{ sessionId: session.id, questionId: question.id, responseId: stored.id, revision: 1 },
				{ sessionId: session.id, questionId: question.id, responseId: stored.id, revision: 2 },
			]);
		});

		it("counts the answer in the results at once, as checking", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");

			await answered(sam.cookie, question.id, "(x+1)(x-1)");
			await answered(kim.cookie, question.id, "x^2-1");
			const res = await results(ada, session.id, question.id);

			expect(res.status, res.text).toBe(200);
			expect(res.body.results).toMatchObject({
				sessionId: session.id,
				questionId: question.id,
				type: "io.github.m-messer.engageed.stack",
				responseCount: 2,
				groups: [],
				otherCount: 0,
				checkingCount: 2,
				uncheckedCount: 0,
			});
		});

		it("answers 503 when the evaluate queue is down, with the answer stored and its tally queued, and queues it again on a resend", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);
			evaluateFailing = true;

			const res = await respond(sam.cookie, { questionId: question.id, answer: stackAnswer("(x+1)(x-1)") });

			expectJsonError(res, 503);
			expect(await storedResponses(question.id)).toHaveLength(1);
			expect(jobs.jobs).toHaveLength(1);
			evaluateFailing = false;

			await answered(sam.cookie, question.id, "(x+1)(x-1)");

			const stored = await responseOf(sam.participantId);
			expect(enqueued).toEqual([{ sessionId: session.id, questionId: question.id, responseId: stored.id, revision: 2 }]);
		});
	});

	describe("the results route counts the groups from the stored checks", () => {
		it("lists every group with its count and correctness, the largest first, and counts Other, checking and could not check", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const students = [];
			for (const name of ["A", "B", "C", "D", "E", "F", "G"]) {
				students.push(await joined(session, name));
			}
			const answers = ["(x-1)(x+1)", "(x+1)(x-1)", "x^2-1", "x^2-1", "-1+x^2", "(x-1)^2", "y"];
			for (const [index, student] of students.entries()) {
				await answered(student.cookie, question.id, answers[index]);
			}
			const [correctId, wrongId, unusedId] = await seedGroups(session.id, question.id, [
				{ canonical: TEACHER_ANSWER, correct: true },
				{ canonical: "x^2-1", correct: false },
				{ canonical: "(1-x)(-1-x)", correct: true },
			]);
			const evaluated = (groupId: string | null, correct: boolean): AnswerEvaluation => ({
				status: "evaluated",
				correct,
				groupId,
				canonical: null,
			});
			await storeCheck(students[0].participantId, evaluated(correctId, true));
			await storeCheck(students[1].participantId, evaluated(correctId, true));
			await storeCheck(students[2].participantId, evaluated(wrongId, false));
			await storeCheck(students[3].participantId, evaluated(wrongId, false));
			await storeCheck(students[4].participantId, evaluated(wrongId, false));
			await storeCheck(students[5].participantId, evaluated(null, false));
			// students[6] has not been checked yet; one more could not be checked.
			const late = await joined(session, "H");
			await answered(late.cookie, question.id, "\\frac{");
			await storeCheck(late.participantId, { status: "failed", reason: "rejected" });

			const res = await results(ada, session.id, question.id);

			expect(res.status, res.text).toBe(200);
			expect(res.body.results).toEqual({
				sessionId: session.id,
				questionId: question.id,
				version: expect.any(Number),
				type: "io.github.m-messer.engageed.stack",
				responseCount: 8,
				groups: [
					{ id: wrongId, latex: "x^2-1", count: 3, correct: false },
					{ id: correctId, latex: TEACHER_ANSWER, count: 2, correct: true },
					{ id: unusedId, latex: "(1-x)(-1-x)", count: 0, correct: true },
				],
				otherCount: 1,
				checkingCount: 1,
				uncheckedCount: 1,
			});
		});

		it("answers with the version the session pinned, whatever the head now says", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);
			await answered(sam.cookie, question.id, "(x+1)(x-1)");
			await changeHead(question.id, "changed-head-answer");

			const res = await results(ada, session.id, question.id);

			expect(res.status, res.text).toBe(200);
			expect(res.body.question).toMatchObject({
				id: question.id,
				type: "io.github.m-messer.engageed.stack",
				content: { teacherAnswer: TEACHER_ANSWER, answerTest: ANSWER_TEST, maxGroups: 10 },
			});
			expect(res.text).not.toContain("changed-head-answer");
		});

		it("gives another instructor the same 404 as a session that does not exist, and leaves the results as they were", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { question, session } = await started(ada);
			const sam = await joined(session);
			await answered(sam.cookie, question.id, "(x+1)(x-1)");
			const before = await results(ada, session.id, question.id);
			expect(before.status, before.text).toBe(200);

			const theirs = await results(bob, session.id, question.id);
			const missing = await results(bob, randomUUID(), question.id);

			expectJsonError(theirs, 404, SESSION_NOT_FOUND);
			expect(snapshot(theirs)).toEqual(snapshot(missing));
			const after = await results(ada, session.id, question.id);
			expect(after.status, after.text).toBe(200);
			expect(after.body).toEqual(before.body);
		});
	});

	describe("the results route and /me/question never call a checker", () => {
		it("reads stored checks only: no checker call, and both answer while the checker is down", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);
			await answered(sam.cookie, question.id, "(x+1)(x-1)");
			const [groupId] = await seedGroups(session.id, question.id, [{ canonical: TEACHER_ANSWER, correct: true }]);
			await storeCheck(sam.participantId, { status: "evaluated", correct: true, groupId, canonical: TEACHER_ANSWER });
			const down = recordedFacade({ behaviour: { mode: "fail" } });
			checker.use(down);
			const callsBefore = working.callCount();

			const open = await currentQuestion(sam.cookie);
			const tally = await results(ada, session.id, question.id);
			parsedSession(await closeQuestion(ada, session.id, question.id));
			parsedSession(await setRevealed(ada, session.id, question.id));
			const revealed = await currentQuestion(sam.cookie);
			const closedTally = await results(ada, session.id, question.id);

			expect([open.status, tally.status, revealed.status, closedTally.status]).toEqual([200, 200, 200, 200]);
			expect(revealed.body.feedback).toMatchObject({ type: "io.github.m-messer.engageed.stack", verdict: "correct" });
			expect(closedTally.body.results).toMatchObject({ type: "io.github.m-messer.engageed.stack", groups: [{ id: groupId, count: 1 }] });
			expect(down.callCount()).toBe(0);
			expect(working.callCount()).toBe(callsBefore);
		});

		it("never calls a checker when a student answers", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);
			const callsBefore = working.callCount();

			await answered(sam.cookie, question.id, "(x+1)(x-1)");

			expect(working.callCount()).toBe(callsBefore);
		});
	});

	describe("feedback on reveal comes from the stored check and the pinned version, with the teacher answer alone", () => {
		it("gives checking, could not check, correct and incorrect, each with the pinned teacher answer and explanation", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada, { explanation: "A difference of two squares." });
			const pending = await joined(session, "Pending");
			const failed = await joined(session, "Failed");
			const right = await joined(session, "Right");
			const wrong = await joined(session, "Wrong");
			await answered(pending.cookie, question.id, "(x+1)(x-1)");
			await answered(failed.cookie, question.id, "\\frac{");
			await answered(right.cookie, question.id, "(x+1)(x-1)");
			await answered(wrong.cookie, question.id, "x^2-1");
			const [rightGroup, wrongGroup] = await seedGroups(session.id, question.id, [
				{ canonical: TEACHER_ANSWER, correct: true },
				{ canonical: "x^2-1", correct: false },
			]);
			await storeCheck(failed.participantId, { status: "failed", reason: "timeout" });
			await storeCheck(right.participantId, { status: "evaluated", correct: true, groupId: rightGroup, canonical: TEACHER_ANSWER });
			await storeCheck(wrong.participantId, { status: "evaluated", correct: false, groupId: wrongGroup, canonical: "x^2-1" });
			// The head changes after the pin: feedback must come from the version the session showed.
			await changeHead(question.id, "changed-head-answer", "changed-head-explanation");
			parsedSession(await closeQuestion(ada, session.id, question.id));
			parsedSession(await setRevealed(ada, session.id, question.id));

			const feedback = async (cookie: string) => {
				const { body, text } = await shown(cookie);
				expect(body.phase).toBe("closed");
				expect(text).not.toContain("changed-head");
				expect(text).not.toContain(ANSWER_TEST);
				expect(text).not.toContain("answerTest");
				return body.feedback;
			};
			const common = { type: "io.github.m-messer.engageed.stack", explanation: "A difference of two squares.", acceptedAnswers: [TEACHER_ANSWER] };

			expect(await feedback(pending.cookie)).toEqual({ ...common, verdict: "checking", checkFailed: false });
			expect(await feedback(failed.cookie)).toEqual({ ...common, verdict: "ungraded", checkFailed: true });
			expect(await feedback(right.cookie)).toEqual({ ...common, verdict: "correct", checkFailed: false });
			expect(await feedback(wrong.cookie)).toEqual({ ...common, verdict: "incorrect", checkFailed: false });
		});

		it("moves from checking to the verdict once the check is stored, as the student page polls", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);
			await answered(sam.cookie, question.id, "(x+1)(x-1)");
			parsedSession(await closeQuestion(ada, session.id, question.id));
			parsedSession(await setRevealed(ada, session.id, question.id));
			const before = (await shown(sam.cookie)).body.feedback;

			await storeCheck(sam.participantId, { status: "evaluated", correct: true, groupId: null, canonical: TEACHER_ANSWER });

			expect(before).toMatchObject({ type: "io.github.m-messer.engageed.stack", verdict: "checking" });
			expect((await shown(sam.cookie)).body.feedback).toMatchObject({ type: "io.github.m-messer.engageed.stack", verdict: "correct", checkFailed: false });
		});

		it("gives unanswered, with the teacher answer, to a student who did not answer", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);
			parsedSession(await closeQuestion(ada, session.id, question.id));
			parsedSession(await setRevealed(ada, session.id, question.id));

			expect((await shown(sam.cookie)).body.feedback).toMatchObject({
				type: "io.github.m-messer.engageed.stack",
				verdict: "unanswered",
				checkFailed: false,
				acceptedAnswers: [TEACHER_ANSWER],
			});
		});

		it("gives no feedback, and no teacher answer, while the closed question's answer is not revealed, nor once it is hidden again", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);
			await answered(sam.cookie, question.id, "x^2-1");
			await storeCheck(sam.participantId, { status: "evaluated", correct: false, groupId: null, canonical: "x^2-1" });
			parsedSession(await closeQuestion(ada, session.id, question.id));

			const closed = await shown(sam.cookie);
			parsedSession(await setRevealed(ada, session.id, question.id));
			parsedSession(await setRevealed(ada, session.id, question.id, false));
			const hidden = await shown(sam.cookie);

			for (const { body, text } of [closed, hidden]) {
				expect(body).toMatchObject({ phase: "closed", answer: stackAnswer("x^2-1"), feedback: null });
				expect(text).not.toContain(TEACHER_ANSWER);
				expect(text).not.toContain("acceptedAnswers");
				expect(text).not.toContain(ANSWER_TEST);
			}
		});

		it("never puts correctness, the teacher answer or the answer test on the student's socket", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);
			await answered(sam.cookie, question.id, "x^2-1");
			await storeCheck(sam.participantId, { status: "evaluated", correct: false, groupId: null, canonical: "x^2-1" });
			const socket = await watcher(sockets.url, { cookie: sam.cookie });
			watchers.push(socket);
			expect(await socket.studentWatch()).toMatchObject({ ok: true });
			const received: unknown[] = [];
			socket.socket.onAny((event: string, ...payload: unknown[]) => received.push({ event, payload }));

			parsedSession(await closeQuestion(ada, session.id, question.id));
			parsedSession(await setRevealed(ada, session.id, question.id));
			await quietPeriod();

			expect(received.length).toBeGreaterThan(0);
			const seen = JSON.stringify(received);
			expect(seen).not.toContain(TEACHER_ANSWER);
			expect(seen).not.toContain(ANSWER_TEST);
			expect(seen).not.toMatch(/verdict|acceptedAnswers|teacherAnswer|answerTest|checkFailed|"correct"|incorrect/);
		});
	});
});
