import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Response } from "supertest";
import type { Redis } from "ioredis";
import { z } from "zod";
import { asc, eq } from "drizzle-orm";
import {
	collectionResponseSchema,
	currentQuestionResponseSchema,
	errorResponseSchema,
	type EvaluateJob,
	participantSessionResponseSchema,
	QUESTION_CLOSED,
	type Session,
	sessionResponseSchema,
} from "@engageed/shared";
import { collections as collectionsTable, questions as questionsTable, responses as responsesTable } from "@engageed/db";
import { shortAnswerAnswerSchema, shortAnswerContentSchema, shortAnswerQuestionSchema } from "@engageed/plugin-short-answer";
import { ANSWER_WRONG_TYPE } from "../../../src/services/responses";
import { QUESTION_NOT_FOUND } from "../../../src/routes/questions";
import { SESSION_NOT_FOUND } from "../../../src/routes/sessions";
import { createParticipantsRouter } from "../../../src/routes/participants";
import type { EvaluateQueue } from "../../../src/services/evaluate-queue";
import { createParticipantStore } from "../../../src/services/participants";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createRedisRateLimiter } from "../../../src/services/rate-limit";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createResponseStore } from "../../../src/services/responses";
import { createResultsQueue } from "../../../src/services/results-queue";
import { createFakeOidc } from "../../support/auth";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { http, loadLiveSessionSeams, type LiveSessionSeams, type Replica, startReplica } from "../../support/live-sessions";
import {
	loadParticipantSeams,
	PARTICIPANT_COOKIE_NAME,
	type ParticipantSeams,
	participantToken,
	TEST_PARTICIPANT_TOKEN,
} from "../../support/participants";
import { mcqInput, shortAnswerInput } from "../../support/questions";
import { createRecordingJobQueue, TEST_RESPONSE_LIMITS } from "../../support/responses";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// Acceptance tests for F16 "short answers", slice 2 (shared), against live
// Postgres and Valkey: criteria 1 (storage and ownership), 2 (the student's
// question), 3 (answering), 4 and 5 (the results route's groups and
// matching), 6 (feedback on reveal) and 7 (an answer is text and comes back
// as typed), from the acceptance criteria and the shared contract.
//
// One API replica as src/index.ts builds it, with no checker facade: the
// questions router, the participants router with a recording evaluate queue
// that must stay empty, and the sessions router with the results route. The
// type has no checker, so nothing here simulates a worker's checks.
// Skipped when Postgres or Valkey does not answer, unless
// REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("short answer API acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const BATCH_MS = 150;

const TYPE = "io.github.m-messer.engageed.short-answer";

/** The accepted answers the questions here are created with: never what a student may be shown before the reveal. */
const ACCEPTED = ["Paris", "Lutetia"];

const PROMPT = "What is the capital of France?";

const strictQuestion = shortAnswerQuestionSchema.extend({ content: shortAnswerContentSchema.strict() }).strict();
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

const answerOf = (text: unknown) => ({ type: TYPE, text });

/** The first message the shared contract gives for an answer: what the API must answer with. */
function contractMessage(answer: unknown): string {
	const parsed = shortAnswerAnswerSchema.safeParse(answer);
	expect(parsed.success, "the case is invalid by the contract").toBe(false);
	return parsed.error?.issues[0]?.message ?? "";
}

describe.skipIf(!reachable)("short answer API acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance-short-answer:${randomBytes(4).toString("hex")}:`;
	const connections: Redis[] = [];
	const replicas: Replica[] = [];
	const sessionIds: string[] = [];
	const oidc = createFakeOidc();
	const jobs = createRecordingJobQueue();
	const enqueued: EvaluateJob[] = [];
	const evaluateQueue: EvaluateQueue = {
		async enqueue(job) {
			enqueued.push(job);
		},
	};
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let liveSeams: LiveSessionSeams;
	let participantSeams: ParticipantSeams;
	let redis: Redis;
	let api: Replica;

	beforeAll(async () => {
		liveSeams = await loadLiveSessionSeams();
		participantSeams = await loadParticipantSeams();
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = createRequestRedisConnection(redisUrl, "acceptance-short-answer-check");
		connections.push(redis);

		const connection = createRequestRedisConnection(redisUrl, "acceptance-short-answer");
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
		});
		replicas.push(api);
	});

	beforeEach(() => {
		enqueued.length = 0;
		jobs.jobs.length = 0;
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

	const createCollection = async (who: SignedInInstructor, title = "Geography") => {
		const res = await http(api).post("/api/collections").set("Cookie", who.cookie).send({ title }).expect(201);
		return collectionResponseSchema.parse(res.body).collection;
	};
	const questionsPath = (collectionId: string) => `/api/collections/${collectionId}/questions`;
	const createQuestion = (who: SignedInInstructor, collectionId: string, body: object) =>
		http(api).post(questionsPath(collectionId)).set("Cookie", who.cookie).send(body);
	const readQuestion = (who: SignedInInstructor, collectionId: string, questionId: string) =>
		http(api).get(`${questionsPath(collectionId)}/${questionId}`).set("Cookie", who.cookie);
	const replaceQuestion = (who: SignedInInstructor, collectionId: string, questionId: string, body: object) =>
		http(api).put(`${questionsPath(collectionId)}/${questionId}`).set("Cookie", who.cookie).send(body);
	const deleteQuestion = (who: SignedInInstructor, collectionId: string, questionId: string) =>
		http(api).delete(`${questionsPath(collectionId)}/${questionId}`).set("Cookie", who.cookie).send({});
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
	 * short answer question with `body`'s content (ACCEPTED by default), open,
	 * and whose second is an MCQ.
	 */
	async function started(who: SignedInInstructor, body: object = shortAnswerInput(PROMPT, ACCEPTED, { explanation: "On the Seine." })) {
		const collection = await createCollection(who);
		const created = await createQuestion(who, collection.id, body);
		expect(created.status, created.text).toBe(201);
		const question = strictQuestionResponse.parse(created.body).question;
		const mcqRes = await createQuestion(who, collection.id, mcqInput("Which is a vector?", 2));
		expect(mcqRes.status, mcqRes.text).toBe(201);
		const mcq = mcqRes.body.question as { id: string };
		const startRes = await http(api).post(`/api/collections/${collection.id}/sessions`).set("Cookie", who.cookie).send({});
		const session = parsedSession(startRes, 201);
		sessionIds.push(session.id);
		parsedSession(await setCurrent(who, session.id, question.id));
		return { collection, question, mcq, session };
	}

	/** Joins `session` as `name`; the participant's cookie to send. */
	async function joined(session: Pick<Session, "joinCode">, name = "Sam") {
		const res = await http(api).post("/api/participants").send({ joinCode: session.joinCode, displayName: name });
		expect(res.status, res.text).toBe(201);
		const token = participantToken(res);
		expect(token).toBeDefined();
		participantSessionResponseSchema.parse(res.body);
		return { cookie: `${PARTICIPANT_COOKIE_NAME}=${token}` };
	}

	/** Answers with `text` and expects 200. */
	async function answered(cookie: string, questionId: string, text: string) {
		const res = await respond(cookie, { questionId, answer: answerOf(text) });
		expect(res.status, res.text).toBe(200);
		return res;
	}

	/** What a participant's GET /me/question answers, strict to the contract. */
	async function shown(cookie: string) {
		const res = await currentQuestion(cookie);
		expect(res.status, res.text).toBe(200);
		return { body: currentQuestionResponseSchema.strict().parse(res.body), text: res.text };
	}

	/** Every stored response to the question, with its answer and revision. */
	const storedResponses = (questionId: string) =>
		postgres.db
			.select({ answer: responsesTable.answer, revision: responsesTable.answerRevision, evaluation: responsesTable.evaluation })
			.from(responsesTable)
			.where(eq(responsesTable.questionId, questionId))
			.orderBy(asc(responsesTable.createdAt));

	/** Changes the question's editable head behind the session's back, so the pinned version and the head differ. */
	async function changeHead(questionId: string, acceptedAnswers: string[], explanation = "A newer explanation.") {
		await postgres.db
			.update(questionsTable)
			.set({ content: { acceptedAnswers, caseSensitive: false, ignoreAccents: false, maxGroups: 10 }, explanation })
			.where(eq(questionsTable.id, questionId));
	}

	describe("criterion 1: a short answer question is stored in Postgres, and is its owner's", () => {
		it("stores the accepted answers in the instructor's order, with the options' defaults, and reads them back", async () => {
			const ada = await instructor("Ada");
			const collection = await createCollection(ada);

			const res = await createQuestion(ada, collection.id, shortAnswerInput(PROMPT, ["Lutetia", "Paris"]));

			expect(res.status, res.text).toBe(201);
			const { question } = strictQuestionResponse.parse(res.body);
			const [row] = await postgres.db
				.select({ type: questionsTable.type, content: questionsTable.content })
				.from(questionsTable)
				.where(eq(questionsTable.id, question.id));
			expect(row).toEqual({
				type: TYPE,
				content: { acceptedAnswers: ["Lutetia", "Paris"], caseSensitive: false, ignoreAccents: false, maxGroups: 10 },
			});
			const back = await readQuestion(ada, collection.id, question.id);
			expect(strictQuestionResponse.parse(back.body).question).toEqual(question);
		});

		it("replaces the question, and a replace that leaves an option out goes back to its default", async () => {
			const ada = await instructor("Ada");
			const collection = await createCollection(ada);
			const created = await createQuestion(ada, collection.id, shortAnswerInput(PROMPT, ["Paris"], { content: { caseSensitive: true, ignoreAccents: true } }));
			const { question } = strictQuestionResponse.parse(created.body);

			const res = await replaceQuestion(ada, collection.id, question.id, shortAnswerInput(PROMPT, ["Paris", "Lutetia"]));

			expect(res.status, res.text).toBe(200);
			const [row] = await postgres.db.select({ content: questionsTable.content }).from(questionsTable).where(eq(questionsTable.id, question.id));
			expect(row.content).toEqual({ acceptedAnswers: ["Paris", "Lutetia"], caseSensitive: false, ignoreAccents: false, maxGroups: 10 });
		});

		it("refuses a duplicate after normalising, an empty answer and one over 60 characters, writing nothing and leaving the collection untouched", async () => {
			const ada = await instructor("Ada");
			const collection = await createCollection(ada);
			const [before] = await postgres.db
				.select({ updatedAt: collectionsTable.updatedAt })
				.from(collectionsTable)
				.where(eq(collectionsTable.id, collection.id));

			const duplicate = await createQuestion(ada, collection.id, shortAnswerInput(PROMPT, ["Paris", " PARIS. "]));
			const empty = await createQuestion(ada, collection.id, shortAnswerInput(PROMPT, ["Paris", "  "]));
			const tooLong = await createQuestion(ada, collection.id, shortAnswerInput(PROMPT, ["x".repeat(61)]));

			expectJsonError(duplicate, 400);
			expect(duplicate.body.error).toContain("PARIS.");
			expectJsonError(empty, 400);
			expectJsonError(tooLong, 400);
			const rows = await postgres.db.select({ id: questionsTable.id }).from(questionsTable).where(eq(questionsTable.collectionId, collection.id));
			expect(rows).toEqual([]);
			const [after] = await postgres.db
				.select({ updatedAt: collectionsTable.updatedAt })
				.from(collectionsTable)
				.where(eq(collectionsTable.id, collection.id));
			expect(after.updatedAt).toEqual(before.updatedAt);
		});

		it("deletes the question", async () => {
			const ada = await instructor("Ada");
			const collection = await createCollection(ada);
			const { question } = strictQuestionResponse.parse((await createQuestion(ada, collection.id, shortAnswerInput())).body);

			const res = await deleteQuestion(ada, collection.id, question.id);

			expect(res.status, res.text).toBe(204);
			expectJsonError(await readQuestion(ada, collection.id, question.id), 404, QUESTION_NOT_FOUND);
		});

		it("gives another instructor the same 404 as a question that does not exist, for reading, replacing and deleting, and changes nothing", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const collection = await createCollection(ada);
			const { question } = strictQuestionResponse.parse((await createQuestion(ada, collection.id, shortAnswerInput())).body);
			const [before] = await postgres.db.select().from(questionsTable).where(eq(questionsTable.id, question.id));
			const unknown = randomUUID();

			const reads = [await readQuestion(bob, collection.id, question.id), await readQuestion(bob, collection.id, unknown)];
			const replaces = [
				await replaceQuestion(bob, collection.id, question.id, shortAnswerInput("Stolen", ["y"])),
				await replaceQuestion(bob, collection.id, unknown, shortAnswerInput("Stolen", ["y"])),
			];
			const deletes = [await deleteQuestion(bob, collection.id, question.id), await deleteQuestion(bob, collection.id, unknown)];

			for (const [theirs, missing] of [reads, replaces, deletes]) {
				expectJsonError(theirs, 404, QUESTION_NOT_FOUND);
				expect(snapshot(theirs)).toEqual(snapshot(missing));
			}
			const [after] = await postgres.db.select().from(questionsTable).where(eq(questionsTable.id, question.id));
			expect(after).toEqual(before);
		});
	});

	describe("criterion 2: the student sees the prompt and a length limit, never an accepted answer", () => {
		it("shows the open question with content of only its length limit, and nothing that gives an accepted answer away", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);

			const { body, text } = await shown(sam.cookie);

			expect(body).toEqual({
				question: { id: question.id, type: TYPE, prompt: PROMPT, content: { maxLength: 60 } },
				phase: "open",
				answer: null,
				feedback: null,
			});
			for (const accepted of ACCEPTED) {
				expect(text).not.toContain(accepted);
			}
			for (const hidden of ["acceptedAnswers", "caseSensitive", "ignoreAccents", "maxGroups", "On the Seine."]) {
				expect(text).not.toContain(hidden);
			}
		});

		it("shows a poll the same way, with content of only its length limit", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada, shortAnswerInput("One word for today's lecture.", []));
			const sam = await joined(session);

			const { body } = await shown(sam.cookie);

			expect(body.question).toEqual({ id: question.id, type: TYPE, prompt: "One word for today's lecture.", content: { maxLength: 60 } });
		});
	});

	describe("criterion 3: a student's answer replaces their earlier one while the question is open", () => {
		it("stores the answer trimmed, queues its tally and no check, and shows the student their own answer", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);

			const res = await answered(sam.cookie, question.id, "  Paris ");

			expect(res.body).toEqual({ answer: answerOf("Paris"), updatedAt: expect.any(String) });
			const stored = await storedResponses(question.id);
			expect(stored).toHaveLength(1);
			expect(stored[0].answer).toEqual(answerOf("Paris"));
			expect(stored[0].evaluation).toBeNull();
			expect(enqueued, "a type without a checker queues no evaluate job").toEqual([]);
			expect(jobs.jobs.length, "the answer's tally is queued").toBeGreaterThan(0);
			expect((await shown(sam.cookie)).body).toMatchObject({ phase: "open", answer: answerOf("Paris"), feedback: null });
		});

		it("replaces the earlier answer with the second, keeping one response", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);
			await answered(sam.cookie, question.id, "Lyon");

			await answered(sam.cookie, question.id, "Paris");

			const stored = await storedResponses(question.id);
			expect(stored.map((row) => row.answer)).toEqual([answerOf("Paris")]);
			expect(stored[0].revision).toBe(2);
			expect((await shown(sam.cookie)).body.answer).toEqual(answerOf("Paris"));
		});

		it("takes 60 characters, the longest answer, and answers with spaces inside", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);

			await answered(sam.cookie, question.id, "x".repeat(60));
			await answered(sam.cookie, question.id, "carbon dioxide");

			expect((await storedResponses(question.id)).map((row) => row.answer)).toEqual([answerOf("carbon dioxide")]);
		});

		it("refuses an empty, blank, over-long or control-character answer with 400 and the contract's message, storing and queuing nothing", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);
			const answers = [
				answerOf(""),
				answerOf("   "),
				answerOf("x".repeat(61)),
				answerOf("Par\u0000is"),
				answerOf("Par\u0007is"),
				answerOf("Par\u0085is"),
				answerOf("?!."),
				answerOf(42),
				{ type: TYPE },
				{ ...answerOf("Paris"), correct: true },
			];

			for (const answer of answers) {
				const res = await respond(sam.cookie, { questionId: question.id, answer });
				expectJsonError(res, 400, contractMessage(answer));
			}

			expect(await storedResponses(question.id)).toEqual([]);
			expect(enqueued).toEqual([]);
			expect(jobs.jobs).toEqual([]);
		});

		it("leaves the earlier answer as it was when a later one is refused", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);
			await answered(sam.cookie, question.id, "Paris");

			const res = await respond(sam.cookie, { questionId: question.id, answer: answerOf("x".repeat(61)) });

			expectJsonError(res, 400);
			expect((await storedResponses(question.id)).map((row) => row.answer)).toEqual([answerOf("Paris")]);
		});

		it("refuses a multiple-choice answer to the short answer question, and a short answer to an MCQ, with 400", async () => {
			const ada = await instructor("Ada");
			const { question, mcq, session } = await started(ada);
			const sam = await joined(session);

			const toShort = await respond(sam.cookie, { questionId: question.id, answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [randomUUID()] } });
			parsedSession(await setCurrent(ada, session.id, mcq.id));
			const toMcq = await respond(sam.cookie, { questionId: mcq.id, answer: answerOf("Paris") });

			expectJsonError(toShort, 400, ANSWER_WRONG_TYPE);
			expectJsonError(toMcq, 400, ANSWER_WRONG_TYPE);
			expect(await storedResponses(question.id)).toEqual([]);
			expect(await storedResponses(mcq.id)).toEqual([]);
		});

		it("refuses an answer to the closed question with 409, keeping the answer it had", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);
			await answered(sam.cookie, question.id, "Paris");
			parsedSession(await closeQuestion(ada, session.id, question.id));

			const res = await respond(sam.cookie, { questionId: question.id, answer: answerOf("Lyon") });

			expectJsonError(res, 409, QUESTION_CLOSED);
			expect((await storedResponses(question.id)).map((row) => row.answer)).toEqual([answerOf("Paris")]);
		});

		it("refuses an answer without a participant cookie with 401", async () => {
			const ada = await instructor("Ada");
			const { question } = await started(ada);

			const res = await respond("", { questionId: question.id, answer: answerOf("Paris") });

			expectJsonError(res, 401);
			expect(await storedResponses(question.id)).toEqual([]);
		});
	});

	describe("criteria 4 and 5: the results route groups the answers by normalised text", () => {
		/** Joins one student for each text, who answers it. */
		async function classAnswers(session: Pick<Session, "joinCode">, questionId: string, texts: string[]) {
			for (const [index, text] of texts.entries()) {
				const student = await joined(session, `Student ${index}`);
				await answered(student.cookie, questionId, text);
			}
		}

		it("puts Paris, paris with spaces and PARIS. in one correct group, the largest first, with the others after it", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada, shortAnswerInput(PROMPT, ["Paris"]));
			await classAnswers(session, question.id, ["Paris", " paris ", "PARIS.", "Lyon", "Lyon", "Nice"]);

			const res = await results(ada, session.id, question.id);

			expect(res.status, res.text).toBe(200);
			expect(res.body.results).toEqual({
				sessionId: session.id,
				questionId: question.id,
				version: expect.any(Number),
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

		it("gives paris its own incorrect group when case matters", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada, shortAnswerInput(PROMPT, ["Paris"], { content: { caseSensitive: true } }));
			await classAnswers(session, question.id, ["Paris", "Paris", "paris"]);

			const res = await results(ada, session.id, question.id);

			expect(res.body.results.groups).toEqual([
				{ text: "Paris", count: 2, correct: true },
				{ text: "paris", count: 1, correct: false },
			]);
		});

		it("tells resume from résumé unless the question ignores accents", async () => {
			const ada = await instructor("Ada");
			const strict = await started(ada, shortAnswerInput("Word?", ["résumé"]));
			await classAnswers(strict.session, strict.question.id, ["résumé", "resume"]);
			const lenient = await started(ada, shortAnswerInput("Word?", ["résumé"], { content: { ignoreAccents: true } }));
			await classAnswers(lenient.session, lenient.question.id, ["résumé", "resume"]);

			const strictGroups = (await results(ada, strict.session.id, strict.question.id)).body.results.groups;
			const lenientGroups = (await results(ada, lenient.session.id, lenient.question.id)).body.results.groups;

			expect(strictGroups).toEqual([
				{ text: "resume", count: 1, correct: false },
				{ text: "résumé", count: 1, correct: true },
			]);
			expect(lenientGroups).toEqual([{ text: "résumé", count: 2, correct: true }]);
		});

		it("marks no group accepted for a poll", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada, shortAnswerInput("One word?", []));
			await classAnswers(session, question.id, ["Calm", "calm", "Tired"]);

			const res = await results(ada, session.id, question.id);

			expect(res.body.results.groups).toEqual([
				{ text: "Calm", count: 2, correct: false },
				{ text: "Tired", count: 1, correct: false },
			]);
		});

		it("counts a student's replaced answer once, in its latest group", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);
			await answered(sam.cookie, question.id, "Lyon");
			await answered(sam.cookie, question.id, "Paris");

			const res = await results(ada, session.id, question.id);

			expect(res.body.results).toMatchObject({ responseCount: 1, groups: [{ text: "Paris", count: 1, correct: true }] });
		});

		it("gives no groups for a question nobody has answered", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);

			const res = await results(ada, session.id, question.id);

			expect(res.body.results).toMatchObject({ type: TYPE, responseCount: 0, groups: [], otherCount: 0 });
		});

		it("answers with the version the session pinned, whatever the head now says", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada, shortAnswerInput(PROMPT, ["Paris"]));
			await classAnswers(session, question.id, ["Paris", "Berlin"]);
			await changeHead(question.id, ["Berlin"]);

			const res = await results(ada, session.id, question.id);

			expect(res.status, res.text).toBe(200);
			expect(res.body.results.groups).toEqual([
				{ text: "Berlin", count: 1, correct: false },
				{ text: "Paris", count: 1, correct: true },
			]);
			expect(res.body.question).toMatchObject({ id: question.id, type: TYPE, content: { acceptedAnswers: ["Paris"] } });
		});

		it("gives another instructor the same 404 as a session that does not exist, and leaves the results as they were", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { question, session } = await started(ada);
			await classAnswers(session, question.id, ["Paris"]);
			const before = await results(ada, session.id, question.id);

			const theirs = await results(bob, session.id, question.id);
			const missing = await results(bob, randomUUID(), question.id);

			expectJsonError(theirs, 404, SESSION_NOT_FOUND);
			expect(snapshot(theirs)).toEqual(snapshot(missing));
			const after = await results(ada, session.id, question.id);
			expect(after.status, after.text).toBe(200);
			expect(after.body).toEqual(before.body);
		});

		it("refuses a participant's cookie on the results route, which is the instructor's", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);

			const res = await http(api).get(`/api/sessions/${session.id}/questions/${question.id}/results`).set("Cookie", sam.cookie);

			expectJsonError(res, 401);
		});
	});

	describe("criterion 6: feedback on reveal comes from the pinned version", () => {
		it("gives correct, incorrect and unanswered, each with the pinned accepted answers in order and the explanation", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada, shortAnswerInput(PROMPT, ["Paris", "Lutetia"], { explanation: "On the Seine." }));
			const right = await joined(session, "Right");
			const lucky = await joined(session, "Lucky");
			const wrong = await joined(session, "Wrong");
			const silent = await joined(session, "Silent");
			await answered(right.cookie, question.id, "Paris");
			await answered(lucky.cookie, question.id, " lutetia! ");
			await answered(wrong.cookie, question.id, "Lyon");
			// The head changes after the pin: feedback must come from the version the session showed.
			await changeHead(question.id, ["changed-head-answer"], "changed-head-explanation");
			parsedSession(await closeQuestion(ada, session.id, question.id));
			parsedSession(await setRevealed(ada, session.id, question.id));

			const feedback = async (cookie: string) => {
				const { body, text } = await shown(cookie);
				expect(body.phase).toBe("closed");
				expect(text).not.toContain("changed-head");
				return body.feedback;
			};
			const common = { type: TYPE, explanation: "On the Seine.", acceptedAnswers: ["Paris", "Lutetia"] };

			expect(await feedback(right.cookie)).toEqual({ ...common, verdict: "correct" });
			expect(await feedback(lucky.cookie)).toEqual({ ...common, verdict: "correct" });
			expect(await feedback(wrong.cookie)).toEqual({ ...common, verdict: "incorrect" });
			expect(await feedback(silent.cookie)).toEqual({ ...common, verdict: "unanswered" });
		});

		it("gives ungraded to an answer to a poll, with no accepted answers", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada, shortAnswerInput("One word?", []));
			const sam = await joined(session);
			await answered(sam.cookie, question.id, "Calm");
			parsedSession(await closeQuestion(ada, session.id, question.id));
			parsedSession(await setRevealed(ada, session.id, question.id));

			const { body } = await shown(sam.cookie);

			expect(body.feedback).toEqual({ type: TYPE, explanation: "", acceptedAnswers: [], verdict: "ungraded" });
		});

		it("is correct only for the same case when case matters, and for the same accents unless they are ignored", async () => {
			const ada = await instructor("Ada");
			const cased = await started(ada, shortAnswerInput("Q", ["Paris"], { content: { caseSensitive: true } }));
			const accented = await started(ada, shortAnswerInput("Q", ["résumé"], { content: { ignoreAccents: true } }));
			const lower = await joined(cased.session, "Lower");
			const plain = await joined(accented.session, "Plain");
			await answered(lower.cookie, cased.question.id, "paris");
			await answered(plain.cookie, accented.question.id, "resume");
			for (const { session, question } of [cased, accented]) {
				parsedSession(await closeQuestion(ada, session.id, question.id));
				parsedSession(await setRevealed(ada, session.id, question.id));
			}

			expect((await shown(lower.cookie)).body.feedback).toMatchObject({ verdict: "incorrect" });
			expect((await shown(plain.cookie)).body.feedback).toMatchObject({ verdict: "correct" });
		});

		it("gives no feedback, and no accepted answer, while the closed question's answer is not revealed", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);
			await answered(sam.cookie, question.id, "Lyon");
			parsedSession(await closeQuestion(ada, session.id, question.id));

			const { body, text } = await shown(sam.cookie);

			expect(body).toMatchObject({ phase: "closed", answer: answerOf("Lyon"), feedback: null });
			for (const accepted of ACCEPTED) {
				expect(text).not.toContain(accepted);
			}
		});

		it("hides the accepted answers again when the instructor hides the answer", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const sam = await joined(session);
			parsedSession(await closeQuestion(ada, session.id, question.id));
			parsedSession(await setRevealed(ada, session.id, question.id));
			expect((await shown(sam.cookie)).body.feedback).not.toBeNull();

			parsedSession(await setRevealed(ada, session.id, question.id, false));

			const { body, text } = await shown(sam.cookie);
			expect(body.feedback).toBeNull();
			for (const accepted of ACCEPTED) {
				expect(text).not.toContain(accepted);
			}
		});
	});

	describe("criterion 7: an answer is text, and comes back exactly as typed", () => {
		const markup = "<img src=x onerror=alert(1)>";

		it("returns an answer of markup or maths verbatim as a group's text, and in the student's own answer", async () => {
			const ada = await instructor("Ada");
			const { question, session } = await started(ada);
			const first = await joined(session, "First");
			const second = await joined(session, "Second");
			await answered(first.cookie, question.id, markup);
			await answered(second.cookie, question.id, "$x$");

			const res = await results(ada, session.id, question.id);

			expect(res.status, res.text).toBe(200);
			expect(res.body.results.groups.map((group: { text: string }) => group.text).sort()).toEqual(["$x$", markup].sort());
			expect((await shown(first.cookie)).body.answer).toEqual(answerOf(markup));
			expect((await shown(second.cookie)).body.answer).toEqual(answerOf("$x$"));
		});
	});
});
