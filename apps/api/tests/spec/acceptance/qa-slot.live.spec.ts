import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, asc, count, eq } from "drizzle-orm";
import type { Response } from "supertest";
import type { Redis } from "ioredis";
import { z } from "zod";
import { createCheckerFacade } from "@engageed/checkers";
import {
	collectionResponseSchema,
	currentQuestionResponseSchema,
	errorResponseSchema,
	type EvaluateJob,
	type OwnQaQuestion,
	ownQaQuestionSchema,
	participantSessionResponseSchema,
	PREVIEW_NOT_SUPPORTED,
	QA_CLOSED,
	QA_SLOT_STAYS_OPEN,
	type QaQuestion,
	qaQuestionSchema,
	questionListResponseSchema,
	questionResponseSchema,
	questionResultsResponseSchema,
	type QuestionEnvelope as Question,
	type Session,
	type SessionQaSettings,
	type SessionQaState,
	type SessionState,
	sessionResponseSchema,
} from "@engageed/shared";
import {
	questions as questionsTable,
	responses as responsesTable,
	sessions as sessionsTable,
	touchUpdatedAt,
	users as usersTable,
} from "@engageed/db";
import { QUESTION_NOT_FOUND } from "../../../src/routes/questions";
import { SESSION_NOT_FOUND } from "../../../src/routes/sessions";
import { createAnswerPreviewService } from "../../../src/services/answer-preview";
import type { EvaluateQueue } from "../../../src/services/evaluate-queue";
import { driverError } from "../../../src/services/pg-errors";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createResponseStore } from "../../../src/services/responses";
import { createResultsQueue } from "../../../src/services/results-queue";
import { createFakeOidc } from "../../support/auth";
import { TEST_CHECKER_TIMEOUT_MS } from "../../support/checkers";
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
import { loadParticipantSeams, PARTICIPANT_COOKIE_NAME, type ParticipantSeams, participantToken } from "../../support/participants";
import { brokenRedis } from "../../support/previews";
import { audienceQuestionsTable, loadQaSeams, type QaSeams } from "../../support/qa";
import { createQuestion, mcqInput } from "../../support/questions";
import { createRecordingJobQueue, TEST_RESPONSE_LIMITS } from "../../support/responses";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// Acceptance tests for F18 "Q&A", api-slot slice (criterion 3, and the API
// side of criteria 1, 2 and 7 for Q&A slots), written from the acceptance
// criteria, packages/shared/src/qa.ts and the slice's design before any
// implementation.
//
// A Q&A slot is a question of a type whose plugin sets `audienceQuestions`
// on its shared part; the bundled one is the Q&A plugin, whose type is
// QA_TYPE below and whose content is an empty object. Core asks the registry
// for the flag and never names the type. While a slot is on screen:
//
// - session:state's `qa.slot` is true, open or closed;
// - `qa.open` is true while the session is live and Q&A is switched on, or
//   the slot is open, so a slot closed before F18b, when slots still
//   closed, stops asking unless Q&A is on (F18b: no route closes a slot
//   now, so these tests write that row through Drizzle);
// - a question asked while the slot is open carries the slot's question id
//   as `questionId`, in the row, in GET /api/sessions/:id/qa and in
//   qa:asked, whether or not Q&A is also on; otherwise it is null;
// - answering the slot with PUT /api/participants/me/response answers 400
//   ANSWERS_NOT_TAKEN ("This question takes questions, not answers.", from
//   packages/shared/src/qa.ts) and stores nothing, and previewing one answers
//   400 PREVIEW_NOT_SUPPORTED;
// - its results are the plugin's empty results with responseCount 0, and
//   a slot closed and revealed before F18b gives each student the verdict
//   ungraded.
//
// audience_questions.(session_id, question_id) refers to
// session_questions.(session_id, question_id), so a row naming a question the
// session never showed is refused.
//
// The replicas are wired as tests/support/qa.ts describes, with the answer
// routes, the results route and the preview route beside the Q&A routes, all
// on the bundled registry, which must list the Q&A plugin. Until it does,
// creating a slot answers 400 and every test that needs one fails there.
//
// Two replicas share Postgres and Socket.IO through the Redis adapter.
// Skipped when Postgres or Valkey does not answer, unless
// REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("Q&A slot acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

/** The bundled Q&A plugin's type, which is its id (ADR-015). */
const QA_TYPE = "io.github.m-messer.engageed.qa";
/** The 400 sentence of answering a Q&A slot, as packages/shared/src/qa.ts exports it as ANSWERS_NOT_TAKEN. */
const ANSWERS_NOT_TAKEN = "This question takes questions, not answers.";
/** Postgres foreign_key_violation. */
const FOREIGN_KEY_VIOLATION = "23503";
/** How long an instructor may wait to be told of a question: "within about a second". */
const ARRIVAL_MS = 1500;
/** The results queue's batching window in these tests. */
const BATCH_MS = 150;

const strictOwnQuestionResponse = z.object({ question: ownQaQuestionSchema.strict() }).strict();
const strictSessionQaResponse = z.object({ questions: z.array(qaQuestionSchema.strict()) }).strict();

function expectJsonError(res: Response, status: number, message?: string) {
	expect(res.status, `body ${res.text}`).toBe(status);
	expect(res.type).toBe("application/json");
	expect(errorResponseSchema.strict().safeParse(res.body).success, `body ${res.text}`).toBe(true);
	if (message !== undefined) {
		expect(res.body.error).toBe(message);
	}
}

/** Status, type and body of a response, for proving two answers are the same. */
const snapshot = (res: Response) => ({ status: res.status, type: res.type, body: res.text });

/** A Q&A slot's request body: core's prompt and explanation, the plugin's empty content. */
function slotInput(prompt = "Any questions about vectors?", extra: { explanation?: string; content?: unknown } = {}) {
	return { type: QA_TYPE, prompt, content: {}, ...extra };
}

type Student = { cookie: string; participantId: string; name: string };

/** Every qa:asked a socket received, in order. */
type AskedEvents = { asked: unknown[] };

describe.skipIf(!reachable)("Q&A slot acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance-qa-slot:${randomBytes(4).toString("hex")}:`;
	const connections: Redis[] = [];
	const replicas: Replica[] = [];
	const watchers: Watcher[] = [];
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
	let qaSeams: QaSeams;
	let redis: Redis;
	let one: Replica;
	let two: Replica;

	/**
	 * One API replica with the participant routes (Q&A, answers and previews),
	 * the sessions router with Q&A and results, students' sockets and the
	 * Redis adapter.
	 */
	const replica = async () => {
		const qa = qaSeams.createQaStore(postgres.db);
		const connection = createRequestRedisConnection(redisUrl, "acceptance-qa-slot");
		connections.push(connection);
		const responses = createResponseStore(postgres.db);
		const resultsQueue = createResultsQueue(connection, jobs, { batchMs: BATCH_MS });
		const answerPreviews = createAnswerPreviewService({
			db: postgres.db,
			checkers: createCheckerFacade({ checkers: {}, timeoutMs: TEST_CHECKER_TIMEOUT_MS }),
			redis: brokenRedis(),
		});
		const started = await startReplica({
			postgres,
			redisUrl,
			keyPrefix,
			oidc,
			seams: liveSeams,
			connections,
			realtimeRedis: true,
			participants: participantSeams,
			participantsRouterOptions: (realtime) => ({
				qa,
				events: realtime,
				responses,
				resultsQueue,
				evaluateQueue,
				answerPreviews,
				limits: { joinMaxPerIp: 1000, joinWindowSeconds: 300, ...TEST_RESPONSE_LIMITS },
			}),
			sessionsRouterOptions: () => ({ qa }),
			results: { responses, resultsQueue },
		});
		replicas.push(started);
		return started;
	};

	beforeAll(async () => {
		liveSeams = await loadLiveSessionSeams();
		participantSeams = await loadParticipantSeams();
		qaSeams = await loadQaSeams();
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = createRequestRedisConnection(redisUrl, "acceptance-qa-slot-check");
		connections.push(redis);
		one = await replica();
		two = await replica();
	});

	afterEach(() => {
		for (const held of watchers.splice(0)) {
			held.close();
		}
	});

	afterAll(async () => {
		await Promise.all(replicas.map((running) => running.close()));
		const keys = redis
			? [
					...(await redis.keys(`${keyPrefix}*`)),
					...(await Promise.all(sessionIds.map((sessionId) => redis.keys(`engageed:results:${sessionId}:*`)))).flat(),
				]
			: [];
		if (keys.length > 0) {
			await redis.del(...keys);
		}
		await Promise.all(connections.map((connection) => connection.quit().catch(() => undefined)));
		await postgres?.close();
		await database?.drop();
	});

	// REST calls, each through whichever replica is given.
	const ask = (target: Replica, cookie: string, body: unknown) =>
		http(target).post("/api/participants/me/qa").set("Cookie", cookie).send(body as object);
	const listSession = (target: Replica, sessionId: string, cookie: string) =>
		http(target).get(`/api/sessions/${sessionId}/qa`).set("Cookie", cookie);
	const setQa = (target: Replica, sessionId: string, who: SignedInInstructor, body: SessionQaSettings) =>
		http(target).put(`/api/sessions/${sessionId}/qa`).set("Cookie", who.cookie).send(body);
	const setCurrent = (target: Replica, sessionId: string, who: SignedInInstructor, questionId: string | null) =>
		http(target).put(`/api/sessions/${sessionId}/current-question`).set("Cookie", who.cookie).send({ questionId });
	const closeQuestion = (target: Replica, sessionId: string, who: SignedInInstructor, questionId: string) =>
		http(target).post(`/api/sessions/${sessionId}/close-question`).set("Cookie", who.cookie).send({ questionId });
	const setRevealed = (target: Replica, sessionId: string, who: SignedInInstructor, questionId: string, revealed: boolean) =>
		http(target).put(`/api/sessions/${sessionId}/answer-revealed`).set("Cookie", who.cookie).send({ questionId, revealed });
	const end = (target: Replica, sessionId: string, who: SignedInInstructor) =>
		http(target).post(`/api/sessions/${sessionId}/end`).set("Cookie", who.cookie).send({});
	const me = (target: Replica, cookie: string) => http(target).get("/api/participants/me").set("Cookie", cookie);
	const currentQuestion = (target: Replica, cookie: string) => http(target).get("/api/participants/me/question").set("Cookie", cookie);
	const answer = (target: Replica, cookie: string, body: unknown) =>
		http(target).put("/api/participants/me/response").set("Cookie", cookie).send(body as object);
	const preview = (target: Replica, cookie: string, body: unknown) =>
		http(target).post("/api/participants/me/preview").set("Cookie", cookie).send(body as object);
	const results = (target: Replica, sessionId: string, questionId: string, who: SignedInInstructor) =>
		http(target).get(`/api/sessions/${sessionId}/questions/${questionId}/results`).set("Cookie", who.cookie);
	const questionUrl = (question: Pick<Question, "collectionId" | "id">) =>
		`/api/collections/${question.collectionId}/questions/${question.id}`;
	const readQuestion = (target: Replica, question: Pick<Question, "collectionId" | "id">, who: SignedInInstructor) =>
		http(target).get(questionUrl(question)).set("Cookie", who.cookie);
	const replaceQuestion = (target: Replica, question: Pick<Question, "collectionId" | "id">, who: SignedInInstructor, body: object) =>
		http(target).put(questionUrl(question)).set("Cookie", who.cookie).send(body);
	const deleteQuestion = (target: Replica, question: Pick<Question, "collectionId" | "id">, who: SignedInInstructor) =>
		http(target).delete(questionUrl(question)).set("Cookie", who.cookie).send({});
	const listQuestions = (target: Replica, collectionId: string, who: SignedInInstructor) =>
		http(target).get(`/api/collections/${collectionId}/questions`).set("Cookie", who.cookie);

	const instructor = (name: string) => signIn(one.app, oidc, name);

	/** A new collection of `who`'s. */
	async function newCollection(who: SignedInInstructor, title = "Week 18") {
		const res = await http(one).post("/api/collections").set("Cookie", who.cookie).send({ title }).expect(201);
		return collectionResponseSchema.parse(res.body).collection;
	}

	/** Creates a Q&A slot in a collection and expects 201. */
	async function createSlot(who: SignedInInstructor, collectionId: string, body: object = slotInput()): Promise<Question> {
		const res = await http(one).post(`/api/collections/${collectionId}/questions`).set("Cookie", who.cookie).send(body);
		expect(res.status, `creating a Q&A slot: ${res.text}`).toBe(201);
		return questionResponseSchema.parse(res.body).question;
	}

	/**
	 * A live session of a new collection of `who`'s holding an MCQ, a Q&A slot
	 * and a second Q&A slot, in that order, with nothing on screen and Q&A as
	 * `qa` says (off by default, as a session starts).
	 */
	async function started(who: SignedInInstructor, qa: SessionQaSettings | "off" = "off") {
		const collection = await newCollection(who);
		const mcq = await createQuestion(one.app, who, collection.id, mcqInput("Which is a vector?", 3));
		const slot = await createSlot(who, collection.id, slotInput("Any questions about vectors?", { explanation: "Thanks for asking." }));
		const secondSlot = await createSlot(who, collection.id, slotInput("Any questions about scalars?"));
		const startedRes = await http(one).post(`/api/collections/${collection.id}/sessions`).set("Cookie", who.cookie).send({});
		expect(startedRes.status, startedRes.text).toBe(201);
		const session: Session = sessionResponseSchema.parse(startedRes.body).session;
		sessionIds.push(session.id);
		if (qa !== "off") {
			const set = await setQa(one, session.id, who, qa);
			expect(set.status, set.text).toBe(200);
		}
		return { collection, mcq, slot, secondSlot, session };
	}

	/** Puts a question on screen, or clears it, and expects 200. */
	async function shown(target: Replica, sessionId: string, who: SignedInInstructor, questionId: string | null) {
		const res = await setCurrent(target, sessionId, who, questionId);
		expect(res.status, res.text).toBe(200);
	}

	/** Closes the question on screen and expects 200. */
	async function closed(target: Replica, sessionId: string, who: SignedInInstructor, questionId: string) {
		const res = await closeQuestion(target, sessionId, who, questionId);
		expect(res.status, res.text).toBe(200);
	}

	/**
	 * Closes the slot on screen, and reveals its answer when asked, as the
	 * routes did before F18b, when a slot still closed. No route closes a slot
	 * any more, so the row is written through Drizzle, as it stands in a
	 * database that upgrades with a closed slot on screen.
	 */
	async function closedBeforeSlotsStayedOpen(sessionId: string, slotId: string, revealed = false) {
		const updated = await postgres.db
			.update(sessionsTable)
			.set({ questionClosed: true, answerRevealed: revealed, updatedAt: touchUpdatedAt(sessionsTable) })
			.where(and(eq(sessionsTable.id, sessionId), eq(sessionsTable.currentQuestionId, slotId)))
			.returning({ id: sessionsTable.id });
		expect(updated, "the slot is on screen").toHaveLength(1);
	}

	/** Joins `session` through `target` as `name`. */
	async function joined(session: Pick<Session, "joinCode">, name: string, target: Replica = one): Promise<Student> {
		const res = await http(target).post("/api/participants").send({ joinCode: session.joinCode, displayName: name });
		expect(res.status, res.text).toBe(201);
		const token = participantToken(res);
		expect(token).toBeDefined();
		const body = participantSessionResponseSchema.parse(res.body);
		return { cookie: `${PARTICIPANT_COOKIE_NAME}=${token}`, participantId: body.participant.id, name };
	}

	/** The Q&A state a participant is told through GET /api/participants/me. */
	async function qaStateOf(target: Replica, student: Student): Promise<SessionQaState> {
		const res = await me(target, student.cookie);
		expect(res.status, res.text).toBe(200);
		return participantSessionResponseSchema.parse(res.body).session.qa;
	}

	/** Asks and expects 201; the question as the student was told it was stored. */
	async function asked(target: Replica, student: Student, text: string): Promise<OwnQaQuestion> {
		const res = await ask(target, student.cookie, { text });
		expect(res.status, res.text).toBe(201);
		return strictOwnQuestionResponse.parse(res.body).question;
	}

	/** The session's questions as its owner reads them, expecting 200. */
	async function sessionList(target: Replica, sessionId: string, who: SignedInInstructor): Promise<QaQuestion[]> {
		const res = await listSession(target, sessionId, who.cookie);
		expect(res.status, res.text).toBe(200);
		return strictSessionQaResponse.parse(res.body).questions;
	}

	/** Every stored row of a session's audience questions, oldest first. */
	const rowsOf = (sessionId: string) =>
		postgres.db
			.select()
			.from(audienceQuestionsTable)
			.where(eq(audienceQuestionsTable.sessionId, sessionId))
			.orderBy(asc(audienceQuestionsTable.createdAt), asc(audienceQuestionsTable.id));

	/** How many answers are stored for one question in one session. */
	async function answerCount(sessionId: string, questionId: string): Promise<number> {
		const [row] = await postgres.db
			.select({ total: count() })
			.from(responsesTable)
			.where(and(eq(responsesTable.sessionId, sessionId), eq(responsesTable.questionId, questionId)));
		return row.total;
	}

	/** The stored question row, hidden ones included. */
	async function questionRow(questionId: string) {
		const [row] = await postgres.db.select().from(questionsTable).where(eq(questionsTable.id, questionId));
		return row;
	}

	async function watching(target: Replica, cookie: string) {
		const socket = await watcher(target.url, { cookie });
		watchers.push(socket);
		return socket;
	}

	/** An instructor socket on `target` watching `sessionId`, recording qa:asked. */
	async function instructorWatching(target: Replica, who: SignedInInstructor, sessionId: string): Promise<AskedEvents> {
		const socket = await watching(target, who.cookie);
		expect((await socket.watch(sessionId)).ok).toBe(true);
		const received: AskedEvents = { asked: [] };
		socket.socket.on("qa:asked" as never, ((payload: unknown) => received.asked.push(payload)) as never);
		return received;
	}

	/** A student socket on `target` after student:watch. */
	async function studentWatching(target: Replica, student: Student) {
		const socket = await watching(target, student.cookie);
		expect((await socket.studentWatch()).ok).toBe(true);
		return socket;
	}

	/** Runs `change` and gives the session:state it pushes to `socket`. */
	async function stateAfter(socket: Watcher, change: () => Promise<unknown>): Promise<SessionState> {
		const pending = socket.nextState();
		await change();
		return pending;
	}

	describe("criterion 3: a Q&A slot in a collection, through the question routes", () => {
		it("creates a slot with a prompt and empty content, 201, and lists it with the collection's questions", async () => {
			const ada = await instructor("Ada");
			const collection = await newCollection(ada);

			const res = await http(two).post(`/api/collections/${collection.id}/questions`).set("Cookie", ada.cookie).send(slotInput("Any questions?"));

			expect(res.status, res.text).toBe(201);
			const question = questionResponseSchema.parse(res.body).question;
			expect(question).toMatchObject({ type: QA_TYPE, prompt: "Any questions?", content: {}, collectionId: collection.id });
			const list = await listQuestions(one, collection.id, ada);
			expect(list.status).toBe(200);
			expect(questionListResponseSchema.parse(list.body).questions.map((listed) => listed.id)).toEqual([question.id]);
			expect((await questionRow(question.id))?.type).toBe(QA_TYPE);
		});

		it("keeps the explanation and revealOnClose, which are core's", async () => {
			const ada = await instructor("Ada");
			const collection = await newCollection(ada);

			const question = await createSlot(ada, collection.id, { ...slotInput("Any questions?"), explanation: "Ask away.", revealOnClose: true });

			expect(question).toMatchObject({ type: QA_TYPE, content: {}, explanation: "Ask away.", revealOnClose: true });
		});

		it("edits a slot's prompt with PUT, keeping its content empty", async () => {
			const ada = await instructor("Ada");
			const collection = await newCollection(ada);
			const slot = await createSlot(ada, collection.id);

			const res = await replaceQuestion(two, slot, ada, slotInput("Questions on chapter 2?"));

			expect(res.status, res.text).toBe(200);
			expect(questionResponseSchema.parse(res.body).question).toMatchObject({ id: slot.id, type: QA_TYPE, prompt: "Questions on chapter 2?", content: {} });
			const read = await readQuestion(one, slot, ada);
			expect(questionResponseSchema.parse(read.body).question.prompt).toBe("Questions on chapter 2?");
		});

		it("deletes a slot never shown, 204, and it is gone", async () => {
			const ada = await instructor("Ada");
			const collection = await newCollection(ada);
			const slot = await createSlot(ada, collection.id);

			const res = await deleteQuestion(two, slot, ada);

			expect(res.status, res.text).toBe(204);
			expect(questionListResponseSchema.parse((await listQuestions(one, collection.id, ada)).body).questions).toEqual([]);
			expectJsonError(await readQuestion(one, slot, ada), 404, QUESTION_NOT_FOUND);
		});

		it("refuses content that is not an empty object, 400, storing nothing beside a valid slot", async () => {
			const ada = await instructor("Ada");
			const collection = await newCollection(ada);
			const slot = await createSlot(ada, collection.id);

			for (const content of [{ questions: [] }, { options: [{ text: "A", correct: true }] }, null, "none", []]) {
				const res = await http(one).post(`/api/collections/${collection.id}/questions`).set("Cookie", ada.cookie).send(slotInput("Any?", { content }));
				expectJsonError(res, 400);
			}
			const listed = questionListResponseSchema.parse((await listQuestions(one, collection.id, ada)).body).questions;
			expect(listed.map((question) => question.id)).toEqual([slot.id]);
		});

		it("refuses an edit whose content is not an empty object, 400, leaving the slot as it was", async () => {
			const ada = await instructor("Ada");
			const collection = await newCollection(ada);
			const slot = await createSlot(ada, collection.id);

			expectJsonError(await replaceQuestion(one, slot, ada, slotInput("Changed?", { content: { extra: true } })), 400);

			expect(questionResponseSchema.parse((await readQuestion(two, slot, ada)).body).question).toMatchObject({ prompt: slot.prompt, content: {} });
		});
	});

	describe("criterion 3: another instructor cannot read or change a Q&A slot", () => {
		it("gives B the 404 of a question that does not exist for reading, replacing and deleting A's slot, and A's slot is unchanged", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const collection = await newCollection(ada);
			const slot = await createSlot(ada, collection.id);
			const missing = { collectionId: collection.id, id: randomUUID() };
			const before = await questionRow(slot.id);

			const reads = [await readQuestion(two, slot, bob), await readQuestion(two, missing, ada)];
			const replaces = [
				await replaceQuestion(two, slot, bob, slotInput("Bob's prompt")),
				await replaceQuestion(two, missing, ada, slotInput("Bob's prompt")),
			];
			const deletes = [await deleteQuestion(one, slot, bob), await deleteQuestion(one, missing, ada)];

			for (const [bobs, unknown] of [reads, replaces, deletes]) {
				expectJsonError(bobs, 404);
				expect(snapshot(bobs)).toEqual(snapshot(unknown));
			}
			expect(await questionRow(slot.id)).toEqual(before);
			expect(questionResponseSchema.parse((await readQuestion(one, slot, ada)).body).question).toMatchObject({ prompt: slot.prompt, content: {} });
		});

		it("gives B 404 for adding a slot to A's collection, adding nothing", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const collection = await newCollection(ada);

			const res = await http(two).post(`/api/collections/${collection.id}/questions`).set("Cookie", bob.cookie).send(slotInput());
			const adas = await createSlot(ada, collection.id);

			expectJsonError(res, 404);
			const listed = questionListResponseSchema.parse((await listQuestions(one, collection.id, ada)).body).questions;
			expect(listed.map((question) => question.id)).toEqual([adas.id]);
		});
	});

	describe("criterion 1: session:state says when a Q&A slot is on screen", () => {
		it("tells students on the other replica qa.slot and qa.open while a slot is on screen and open, with Q&A off", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			const sam = await joined(session, "Sam", two);
			const student = await studentWatching(two, sam);

			const state = await stateAfter(student, () => shown(one, session.id, ada, slot.id));

			expect(state).toMatchObject({ currentQuestionId: slot.id, questionPhase: "open" });
			expect(state.qa).toEqual({ open: true, slot: true, perMinute: session.qa.perMinute });
			expect(await qaStateOf(one, sam)).toEqual({ open: true, slot: true, perMinute: session.qa.perMinute });
		});

		it("keeps qa.slot but says Q&A is closed for a slot closed before slots stayed open, with Q&A off", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);

			await closedBeforeSlotsStayedOpen(session.id, slot.id);

			expect(await qaStateOf(two, sam)).toEqual({ open: false, slot: true, perMinute: session.qa.perMinute });
		});

		it("keeps Q&A open for a slot closed before slots stayed open, with Q&A on", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada, { enabled: true, perMinute: 7 });
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);

			await closedBeforeSlotsStayedOpen(session.id, slot.id);

			expect(await qaStateOf(one, sam)).toEqual({ open: true, slot: true, perMinute: 7 });
		});

		it("opens Q&A when it is switched on while a closed slot is on screen, and closes it when switched off", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);
			await closedBeforeSlotsStayedOpen(session.id, slot.id);
			const student = await studentWatching(two, sam);

			const on = await stateAfter(student, () => setQa(one, session.id, ada, { enabled: true, perMinute: 5 }));
			expect(on.qa).toEqual({ open: true, slot: true, perMinute: 5 });

			const off = await stateAfter(student, () => setQa(one, session.id, ada, { enabled: false, perMinute: 5 }));
			expect(off.qa).toEqual({ open: false, slot: true, perMinute: 5 });
		});

		it("keeps Q&A open when it is switched off while the slot is open", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada, { enabled: true, perMinute: 5 });
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);
			const student = await studentWatching(two, sam);

			const off = await stateAfter(student, () => setQa(one, session.id, ada, { enabled: false, perMinute: 5 }));

			expect(off.qa).toEqual({ open: true, slot: true, perMinute: 5 });
		});

		it("is not a slot, and Q&A is closed with it off, for an MCQ on screen, between questions, and after moving off a slot", async () => {
			const ada = await instructor("Ada");
			const { mcq, session, slot } = await started(ada);
			const sam = await joined(session, "Sam");
			const student = await studentWatching(two, sam);

			const onMcq = await stateAfter(student, () => shown(one, session.id, ada, mcq.id));
			expect(onMcq.qa).toEqual({ open: false, slot: false, perMinute: session.qa.perMinute });

			await stateAfter(student, () => shown(one, session.id, ada, slot.id));
			const backToMcq = await stateAfter(student, () => shown(one, session.id, ada, mcq.id));
			expect(backToMcq.qa).toEqual({ open: false, slot: false, perMinute: session.qa.perMinute });

			await stateAfter(student, () => shown(one, session.id, ada, slot.id));
			const cleared = await stateAfter(student, () => shown(one, session.id, ada, null));
			expect(cleared.qa).toEqual({ open: false, slot: false, perMinute: session.qa.perMinute });
		});

		it("reopens Q&A when a closed slot is shown again", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);
			await closedBeforeSlotsStayedOpen(session.id, slot.id);
			expect((await qaStateOf(one, sam)).open).toBe(false);

			await shown(two, session.id, ada, slot.id);

			expect(await qaStateOf(one, sam)).toEqual({ open: true, slot: true, perMinute: session.qa.perMinute });
		});

		it("says all false, beside the limit, once the session ends with a slot on screen and open", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada, { enabled: true, perMinute: 9 });
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);
			const student = await studentWatching(two, sam);

			const ended = await stateAfter(student, async () => {
				const res = await end(one, session.id, ada);
				expect(res.status, res.text).toBe(200);
			});

			expect(ended.qa).toEqual({ open: false, slot: false, perMinute: 9 });
			expect(await qaStateOf(one, sam)).toEqual({ open: false, slot: false, perMinute: 9 });
		});

		it("tells a student who joins, or reloads, while a slot is open, that it is open", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			await shown(one, session.id, ada, slot.id);

			const res = await http(two).post("/api/participants").send({ joinCode: session.joinCode, displayName: "Late" });

			expect(res.status, res.text).toBe(201);
			expect(participantSessionResponseSchema.parse(res.body).session.qa).toEqual({ open: true, slot: true, perMinute: session.qa.perMinute });
			const late = { cookie: `${PARTICIPANT_COOKIE_NAME}=${participantToken(res)}`, participantId: "", name: "Late" };
			expect(await qaStateOf(one, late)).toEqual({ open: true, slot: true, perMinute: session.qa.perMinute });
		});

		it("gives a student the slot on screen through /me/question: its prompt, empty content, open, with no answer or feedback", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);

			const res = await currentQuestion(two, sam.cookie);

			expect(res.status, res.text).toBe(200);
			const body = currentQuestionResponseSchema.parse(res.body);
			expect(body.question).toMatchObject({ id: slot.id, type: QA_TYPE, prompt: slot.prompt, content: {} });
			expect(body).toMatchObject({ phase: "open", answer: null, feedback: null });
		});
	});

	describe("criterion 3: asking in a Q&A slot", () => {
		it("takes a question while a slot is open with Q&A off, storing and listing it with the slot's question id", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);

			const question = await asked(two, sam, "What is a unit vector?");

			expect(Object.keys(question).sort()).toEqual(["askedAt", "id", "text"]);
			const rows = await rowsOf(session.id);
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({ id: question.id, questionId: slot.id, participantId: sam.participantId, text: "What is a unit vector?" });
			expect(await sessionList(one, session.id, ada)).toEqual([{ ...question, questionId: slot.id }]);
		});

		it("tells instructors on both replicas with qa:asked carrying the slot's question id", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);
			const teacherOne = await instructorWatching(one, ada, session.id);
			const teacherTwo = await instructorWatching(two, ada, session.id);

			const question = await asked(two, sam, "Is a vector an arrow?");

			for (const teacher of [teacherOne, teacherTwo]) {
				await expect.poll(() => teacher.asked.length, { timeout: ARRIVAL_MS }).toBe(1);
				expect(qaQuestionSchema.strict().parse(teacher.asked[0])).toEqual({ ...question, questionId: slot.id });
			}
		});

		it("never sends a slot's question to a student socket", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim", two);
			await shown(one, session.id, ada, slot.id);
			const teacher = await instructorWatching(one, ada, session.id);
			const studentSocket = await studentWatching(two, kim);
			const studentAsked: unknown[] = [];
			studentSocket.socket.on("qa:asked" as never, ((payload: unknown) => studentAsked.push(payload)) as never);

			await asked(one, sam, "For the instructor only");
			await expect.poll(() => teacher.asked.length, { timeout: ARRIVAL_MS }).toBe(1);
			await quietPeriod();

			expect(studentAsked).toEqual([]);
		});

		it("gives the slot's question id while the slot is open with Q&A also on", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada, { enabled: true, perMinute: 30 });
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);

			const question = await asked(one, sam, "Asked in the slot with Q&A on");

			expect((await rowsOf(session.id)).map((row) => row.questionId)).toEqual([slot.id]);
			expect(await sessionList(two, session.id, ada)).toEqual([{ ...question, questionId: slot.id }]);
		});

		it("refuses a question in a slot closed before slots stayed open, with Q&A off, 409 QA_CLOSED, storing nothing", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);
			await closedBeforeSlotsStayedOpen(session.id, slot.id);
			const teacher = await instructorWatching(one, ada, session.id);

			expectJsonError(await ask(one, sam.cookie, { text: "Too late?" }), 409, QA_CLOSED);
			await quietPeriod();

			expect(await rowsOf(session.id)).toEqual([]);
			expect(teacher.asked).toEqual([]);
		});

		it("takes a question with a null questionId in a slot closed before slots stayed open, with Q&A on", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada, { enabled: true, perMinute: 30 });
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);
			await closedBeforeSlotsStayedOpen(session.id, slot.id);

			const question = await asked(two, sam, "Asked after the slot closed");

			expect((await rowsOf(session.id)).map((row) => row.questionId)).toEqual([null]);
			expect(await sessionList(one, session.id, ada)).toEqual([{ ...question, questionId: null }]);
		});

		it("gives a null questionId for a question asked with Q&A on and an MCQ or nothing on screen", async () => {
			const ada = await instructor("Ada");
			const { mcq, session, slot } = await started(ada, { enabled: true, perMinute: 30 });
			const sam = await joined(session, "Sam");

			await shown(one, session.id, ada, slot.id);
			const inSlot = await asked(one, sam, "In the slot");
			await shown(one, session.id, ada, mcq.id);
			const onMcq = await asked(two, sam, "With the MCQ open");
			await shown(two, session.id, ada, null);
			const betweenQuestions = await asked(one, sam, "Between questions");

			expect((await rowsOf(session.id)).map((row) => row.questionId)).toEqual([slot.id, null, null]);
			expect((await sessionList(two, session.id, ada)).map((listed) => [listed.id, listed.questionId])).toEqual([
				[inSlot.id, slot.id],
				[onMcq.id, null],
				[betweenQuestions.id, null],
			]);
		});

		it("gives each question the id of the slot it was asked in, reopened slots included", async () => {
			const ada = await instructor("Ada");
			const { secondSlot, session, slot } = await started(ada);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim", two);

			await shown(one, session.id, ada, slot.id);
			const first = await asked(one, sam, "First slot, first time");
			await shown(two, session.id, ada, secondSlot.id);
			const second = await asked(two, kim, "Second slot");
			await shown(one, session.id, ada, slot.id);
			const again = await asked(two, sam, "First slot, shown again");

			expect((await sessionList(one, session.id, ada)).map((listed) => [listed.id, listed.questionId])).toEqual([
				[first.id, slot.id],
				[second.id, secondSlot.id],
				[again.id, slot.id],
			]);
		});

		it("refuses a question in a slot of an ended session, 409 QA_CLOSED", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);
			expect((await end(one, session.id, ada)).status).toBe(200);

			expectJsonError(await ask(two, sam.cookie, { text: "After the end?" }), 409, QA_CLOSED);
			expect(await rowsOf(session.id)).toEqual([]);
		});

		it("refuses a question with an MCQ open and Q&A off, as before, storing nothing", async () => {
			const ada = await instructor("Ada");
			const { mcq, session } = await started(ada);
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, mcq.id);

			expectJsonError(await ask(one, sam.cookie, { text: "Not a slot" }), 409, QA_CLOSED);
			expect(await rowsOf(session.id)).toEqual([]);
		});

		it("holds a slot's questions to the session's per-minute limit", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			expect((await setQa(one, session.id, ada, { enabled: false, perMinute: 1 })).status).toBe(200);
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);

			await asked(one, sam, "Within the limit");
			const second = await ask(two, sam.cookie, { text: "Over the limit" });

			expectJsonError(second, 429);
			expect(second.headers["retry-after"]).toBeDefined();
			expect(await rowsOf(session.id)).toHaveLength(1);
		});
	});

	describe("criterion 3: answering a Q&A slot is refused", () => {
		it("answers 400 ANSWERS_NOT_TAKEN to an answer of the slot's type while it is open, storing and queueing nothing", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);
			const jobsBefore = jobs.jobs.length;
			const enqueuedBefore = enqueued.length;

			for (const body of [
				{ questionId: slot.id, answer: { type: QA_TYPE } },
				{ questionId: slot.id, answer: { type: QA_TYPE, text: "Why is the sky blue?" } },
			]) {
				expectJsonError(await answer(two, sam.cookie, body), 400, ANSWERS_NOT_TAKEN);
			}
			await quietPeriod(BATCH_MS * 2);

			expect(await answerCount(session.id, slot.id)).toBe(0);
			expect(jobs.jobs.length).toBe(jobsBefore);
			expect(enqueued.length).toBe(enqueuedBefore);
			const shownToStudent = currentQuestionResponseSchema.parse((await currentQuestion(one, sam.cookie)).body);
			expect(shownToStudent.answer).toBeNull();
		});

		it("refuses an answer to a slot closed before slots stayed open, storing nothing", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);
			await closedBeforeSlotsStayedOpen(session.id, slot.id);

			const res = await answer(one, sam.cookie, { questionId: slot.id, answer: { type: QA_TYPE } });

			expect([400, 409], res.text).toContain(res.status);
			expect(await answerCount(session.id, slot.id)).toBe(0);
		});

		it("answers 400 PREVIEW_NOT_SUPPORTED to a preview for an open slot", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);

			expectJsonError(await preview(two, sam.cookie, { questionId: slot.id, latex: "x" }), 400, PREVIEW_NOT_SUPPORTED);
		});
	});

	describe("criterion 3: deleting a slot that has questions hides it (ADR-010)", () => {
		it("hides the slot, 204, and its questions stay in the session's list with its questionId", async () => {
			const ada = await instructor("Ada");
			const { collection, session, slot } = await started(ada);
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);
			const question = await asked(one, sam, "Will this survive?");
			await shown(one, session.id, ada, null);

			const res = await deleteQuestion(two, slot, ada);

			expect(res.status, res.text).toBe(204);
			const listed = questionListResponseSchema.parse((await listQuestions(one, collection.id, ada)).body).questions;
			expect(listed.map((listedQuestion) => listedQuestion.id)).not.toContain(slot.id);
			expect((await questionRow(slot.id))?.deletedAt).not.toBeNull();
			expect(await sessionList(two, session.id, ada)).toEqual([{ ...question, questionId: slot.id }]);
			expect((await rowsOf(session.id)).map((row) => row.questionId)).toEqual([slot.id]);
		});

		it("keeps the questions of a deleted slot in the list of the ended session too", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);
			const question = await asked(two, sam, "After the session?");
			expect((await end(one, session.id, ada)).status).toBe(200);

			expect((await deleteQuestion(one, slot, ada)).status).toBe(204);

			expect(await sessionList(one, session.id, ada)).toEqual([{ ...question, questionId: slot.id }]);
		});
	});

	describe("criterion 7: a slot's results and reveal", () => {
		it("answers the results route for a slot 200 with the plugin's empty results and responseCount 0", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);
			await asked(one, sam, "Does asking count as answering?");

			const res = await results(two, session.id, slot.id, ada);

			expect(res.status, res.text).toBe(200);
			const body = questionResultsResponseSchema.parse(res.body);
			const { version, ...rest } = body.results;
			expect(rest).toEqual({ sessionId: session.id, questionId: slot.id, responseCount: 0, type: QA_TYPE });
			expect(version).toBeGreaterThanOrEqual(0);
			expect(body.question).toMatchObject({ id: slot.id, type: QA_TYPE, prompt: slot.prompt, content: {} });
		});

		it("gives B the 404 of a missing session for A's slot's results", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { session, slot } = await started(ada);
			await shown(one, session.id, ada, slot.id);

			const bobs = await results(one, session.id, slot.id, bob);
			const unknown = await results(one, randomUUID(), slot.id, ada);

			expectJsonError(bobs, 404, SESSION_NOT_FOUND);
			expect(snapshot(bobs)).toEqual(snapshot(unknown));
		});

		it("gives a student the verdict ungraded, with the slot's explanation, for a slot closed and revealed before slots stayed open", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);
			await asked(one, sam, "Is there a right answer?");

			await closedBeforeSlotsStayedOpen(session.id, slot.id, true);

			const res = await currentQuestion(one, sam.cookie);
			expect(res.status, res.text).toBe(200);
			const body = currentQuestionResponseSchema.parse(res.body);
			expect(body).toMatchObject({ phase: "closed", answer: null });
			expect(body.feedback).toEqual({ type: QA_TYPE, verdict: "ungraded", explanation: "Thanks for asking." });
		});
	});

	// F18b criterion 1: a Q&A slot is not closed and has no answer to reveal.
	// POST close-question and PUT answer-revealed naming the slot on screen
	// answer 409 QA_SLOT_STAYS_OPEN and change nothing, whether the slot is
	// open or was closed before slots stayed open. Another instructor still
	// gets the 404 of a session that does not exist.
	describe("F18b criterion 1: a Q&A slot stays open until it is cleared", () => {
		const readSession = (target: Replica, sessionId: string, who: SignedInInstructor) =>
			http(target).get(`/api/sessions/${sessionId}`).set("Cookie", who.cookie);

		/** The session as its owner reads it, expecting 200. */
		async function sessionOf(target: Replica, sessionId: string, who: SignedInInstructor): Promise<Session> {
			const res = await readSession(target, sessionId, who);
			expect(res.status, res.text).toBe(200);
			return sessionResponseSchema.parse(res.body).session;
		}

		it("refuses to close an open slot, 409 QA_SLOT_STAYS_OPEN, and the slot stays on screen and open", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);
			const before = await sessionOf(one, session.id, ada);
			const student = await studentWatching(two, sam);
			const statesBefore = student.states.length;

			expectJsonError(await closeQuestion(two, session.id, ada, slot.id), 409, QA_SLOT_STAYS_OPEN);
			await quietPeriod();

			expect(await sessionOf(one, session.id, ada)).toEqual(before);
			expect(before).toMatchObject({ currentQuestionId: slot.id, questionPhase: "open", answerRevealed: false });
			expect(student.states.length, "students are told of no change").toBe(statesBefore);
			expect(await qaStateOf(one, sam)).toEqual({ open: true, slot: true, perMinute: session.qa.perMinute });
			await asked(two, sam, "Still open?");
			expect((await rowsOf(session.id)).map((row) => row.questionId)).toEqual([slot.id]);
		});

		it("refuses to close an open slot with Q&A also on, 409 QA_SLOT_STAYS_OPEN, leaving it open", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada, { enabled: true, perMinute: 6 });
			await shown(one, session.id, ada, slot.id);
			const before = await sessionOf(one, session.id, ada);

			expectJsonError(await closeQuestion(one, session.id, ada, slot.id), 409, QA_SLOT_STAYS_OPEN);

			expect(await sessionOf(two, session.id, ada)).toEqual(before);
			expect(before).toMatchObject({ currentQuestionId: slot.id, questionPhase: "open" });
		});

		it("refuses to close an open slot every time it is asked, as a second click would, changing nothing", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			await shown(one, session.id, ada, slot.id);
			const before = await sessionOf(one, session.id, ada);

			const [first, second] = await Promise.all([
				closeQuestion(one, session.id, ada, slot.id),
				closeQuestion(two, session.id, ada, slot.id),
			]);

			expectJsonError(first, 409, QA_SLOT_STAYS_OPEN);
			expectJsonError(second, 409, QA_SLOT_STAYS_OPEN);
			expect(await sessionOf(one, session.id, ada)).toEqual(before);
		});

		it("refuses to close a slot shown again after another question, 409 QA_SLOT_STAYS_OPEN", async () => {
			const ada = await instructor("Ada");
			const { mcq, session, slot } = await started(ada);
			await shown(one, session.id, ada, slot.id);
			await shown(one, session.id, ada, mcq.id);
			await shown(two, session.id, ada, slot.id);

			expectJsonError(await closeQuestion(one, session.id, ada, slot.id), 409, QA_SLOT_STAYS_OPEN);

			expect(await sessionOf(one, session.id, ada)).toMatchObject({ currentQuestionId: slot.id, questionPhase: "open" });
		});

		for (const revealed of [true, false]) {
			it(`refuses to set an open slot's answer revealed ${revealed}, 409 QA_SLOT_STAYS_OPEN, changing nothing`, async () => {
				const ada = await instructor("Ada");
				const { session, slot } = await started(ada);
				const sam = await joined(session, "Sam");
				await shown(one, session.id, ada, slot.id);
				const before = await sessionOf(one, session.id, ada);

				expectJsonError(await setRevealed(two, session.id, ada, slot.id, revealed), 409, QA_SLOT_STAYS_OPEN);

				expect(await sessionOf(one, session.id, ada)).toEqual(before);
				expect(before).toMatchObject({ currentQuestionId: slot.id, questionPhase: "open", answerRevealed: false });
				expect(await qaStateOf(two, sam)).toEqual({ open: true, slot: true, perMinute: session.qa.perMinute });
			});

			it(`refuses to set the answer revealed ${revealed} of a slot closed before slots stayed open, 409 QA_SLOT_STAYS_OPEN, changing nothing`, async () => {
				const ada = await instructor("Ada");
				const { session, slot } = await started(ada);
				const sam = await joined(session, "Sam");
				await shown(one, session.id, ada, slot.id);
				await closedBeforeSlotsStayedOpen(session.id, slot.id);
				const before = await sessionOf(one, session.id, ada);
				expect(before).toMatchObject({ currentQuestionId: slot.id, questionPhase: "closed", answerRevealed: false });

				expectJsonError(await setRevealed(one, session.id, ada, slot.id, revealed), 409, QA_SLOT_STAYS_OPEN);

				expect(await sessionOf(two, session.id, ada)).toEqual(before);
				const shownToStudent = currentQuestionResponseSchema.parse((await currentQuestion(one, sam.cookie)).body);
				expect(shownToStudent.feedback).toBeNull();
			});

			it(`refuses to set the answer revealed ${revealed} of a slot closed and revealed before slots stayed open, 409 QA_SLOT_STAYS_OPEN, changing nothing`, async () => {
				const ada = await instructor("Ada");
				const { session, slot } = await started(ada);
				await shown(one, session.id, ada, slot.id);
				await closedBeforeSlotsStayedOpen(session.id, slot.id, true);
				const before = await sessionOf(one, session.id, ada);
				expect(before).toMatchObject({ currentQuestionId: slot.id, questionPhase: "closed", answerRevealed: true });

				expectJsonError(await setRevealed(two, session.id, ada, slot.id, revealed), 409, QA_SLOT_STAYS_OPEN);

				expect(await sessionOf(one, session.id, ada)).toEqual(before);
			});
		}

		it("gives B the 404 of a session that does not exist for closing A's slot on screen, and A's slot stays open", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { session, slot } = await started(ada);
			await shown(one, session.id, ada, slot.id);
			const before = await sessionOf(one, session.id, ada);

			const bobs = await closeQuestion(two, session.id, bob, slot.id);
			const unknown = await closeQuestion(two, randomUUID(), bob, slot.id);

			expectJsonError(bobs, 404, SESSION_NOT_FOUND);
			expect(snapshot(bobs)).toEqual(snapshot(unknown));
			expect(await sessionOf(one, session.id, ada)).toEqual(before);
		});

		it("gives B the 404 of a session that does not exist for revealing or hiding the answer of A's slot, open or closed before, and A's session is unchanged", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { session, slot } = await started(ada);
			await shown(one, session.id, ada, slot.id);

			for (const closedFirst of [false, true]) {
				if (closedFirst) {
					await closedBeforeSlotsStayedOpen(session.id, slot.id);
				}
				const before = await sessionOf(one, session.id, ada);
				for (const revealed of [true, false]) {
					const bobs = await setRevealed(two, session.id, bob, slot.id, revealed);
					const unknown = await setRevealed(two, randomUUID(), bob, slot.id, revealed);

					expectJsonError(bobs, 404, SESSION_NOT_FOUND);
					expect(snapshot(bobs)).toEqual(snapshot(unknown));
				}
				expect(await sessionOf(one, session.id, ada)).toEqual(before);
			}
		});

		it("still closes and reveals a question that is not a slot in the same session, after refusing the slot", async () => {
			const ada = await instructor("Ada");
			const { mcq, session, slot } = await started(ada);
			await shown(one, session.id, ada, slot.id);
			expectJsonError(await closeQuestion(one, session.id, ada, slot.id), 409, QA_SLOT_STAYS_OPEN);
			await shown(one, session.id, ada, mcq.id);

			await closed(two, session.id, ada, mcq.id);
			const revealed = await setRevealed(one, session.id, ada, mcq.id, true);

			expect(revealed.status, revealed.text).toBe(200);
			expect(sessionResponseSchema.parse(revealed.body).session).toMatchObject({
				currentQuestionId: mcq.id,
				questionPhase: "closed",
				answerRevealed: true,
			});
			const hidden = await setRevealed(two, session.id, ada, mcq.id, false);
			expect(hidden.status, hidden.text).toBe(200);
			expect(sessionResponseSchema.parse(hidden.body).session).toMatchObject({ questionPhase: "closed", answerRevealed: false });
		});
	});

	describe("storage: audience_questions.question_id refers to a question the session showed", () => {
		/** Runs `statement` and returns the Postgres error code it fails with, or undefined if it succeeds. */
		async function failureCode(statement: () => PromiseLike<unknown>): Promise<string | undefined> {
			try {
				await statement();
				return undefined;
			} catch (error) {
				return (driverError(error) as { code?: string }).code;
			}
		}

		const insertRow = (values: { sessionId: string; participantId: string; text: string; questionId: string | null }) =>
			postgres.db.insert(audienceQuestionsTable).values(values);

		it("refuses a row naming a question the session never showed, one of another session's, or none at all", async () => {
			const ada = await instructor("Ada");
			const first = await started(ada);
			const second = await started(ada);
			const sam = await joined(first.session, "Sam");
			await shown(one, first.session.id, ada, first.slot.id);
			await shown(one, second.session.id, ada, second.slot.id);
			const row = { sessionId: first.session.id, participantId: sam.participantId, text: "Seeded" };

			expect(await failureCode(() => insertRow({ ...row, questionId: first.secondSlot.id }))).toBe(FOREIGN_KEY_VIOLATION);
			expect(await failureCode(() => insertRow({ ...row, questionId: first.mcq.id }))).toBe(FOREIGN_KEY_VIOLATION);
			expect(await failureCode(() => insertRow({ ...row, questionId: second.slot.id }))).toBe(FOREIGN_KEY_VIOLATION);
			expect(await failureCode(() => insertRow({ ...row, questionId: randomUUID() }))).toBe(FOREIGN_KEY_VIOLATION);
			expect(await rowsOf(first.session.id)).toEqual([]);
		});

		it("takes a row naming a question the session showed, and one naming none", async () => {
			const ada = await instructor("Ada");
			const { session, slot } = await started(ada);
			const sam = await joined(session, "Sam");
			await shown(one, session.id, ada, slot.id);
			const row = { sessionId: session.id, participantId: sam.participantId, text: "Seeded" };

			expect(await failureCode(() => insertRow({ ...row, questionId: slot.id }))).toBeUndefined();
			expect(await failureCode(() => insertRow({ ...row, questionId: null }))).toBeUndefined();
			expect((await rowsOf(session.id)).map((stored) => stored.questionId)).toEqual([slot.id, null]);
		});
	});

	describe("storage: a slot's questions go with their session by the usual delete paths", () => {
		/** An ended session of `who`'s with one question asked in its slot and one asked with none open. */
		async function endedWithSlotQuestions(who: SignedInInstructor) {
			const running = await started(who, { enabled: true, perMinute: 5 });
			const sam = await joined(running.session, "Sam");
			await shown(one, running.session.id, who, running.slot.id);
			await asked(one, sam, "In the slot");
			await shown(one, running.session.id, who, null);
			await asked(two, sam, "With none open");
			expect((await end(one, running.session.id, who)).status).toBe(200);
			expect((await rowsOf(running.session.id)).map((row) => row.questionId)).toEqual([running.slot.id, null]);
			return running;
		}

		/** How many session rows have this id: 0 once it is deleted. */
		async function sessionRowCount(sessionId: string): Promise<number> {
			const [row] = await postgres.db.select({ total: count() }).from(sessionsTable).where(eq(sessionsTable.id, sessionId));
			return row.total;
		}

		it("deletes the collection, 204, and its ended session's audience questions with the session", async () => {
			const ada = await instructor("Ada");
			const { collection, session } = await endedWithSlotQuestions(ada);

			const res = await http(two).delete(`/api/collections/${collection.id}`).set("Cookie", ada.cookie).send({});

			expect(res.status, res.text).toBe(204);
			expect(await sessionRowCount(session.id)).toBe(0);
			expect(await rowsOf(session.id)).toEqual([]);
			expectJsonError(await listSession(one, session.id, ada.cookie), 404, SESSION_NOT_FOUND);
		});

		it("deletes the instructor, and with them their sessions and the audience questions asked in their slots", async () => {
			const ada = await instructor("Ada");
			const { session } = await endedWithSlotQuestions(ada);

			// No route deletes an account: the users row cascades, as removing an instructor does.
			await postgres.db.delete(usersTable).where(eq(usersTable.id, ada.id));

			expect(await sessionRowCount(session.id)).toBe(0);
			expect(await rowsOf(session.id)).toEqual([]);
		});
	});
});
