import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { asc, eq } from "drizzle-orm";
import type { Response } from "supertest";
import type { Redis } from "ioredis";
import { collectionResponseSchema, type CurrentQuestionResponse, currentQuestionResponseSchema, errorResponseSchema, type FeedbackVerdict, participantSessionResponseSchema, type QuestionEnvelope as Question, questionResponseSchema, sessionResponseSchema, sessionStateSchema, type Session, type SessionState, watchSessionAckSchema } from "@engageed/shared";
import { type McqQuestion } from "@engageed/plugin-mcq";
import { questionVersions } from "@engageed/db";
import { SESSION_ENDED, SESSION_NOT_FOUND } from "../../../src/routes/sessions";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createRedisRateLimiter } from "../../../src/services/rate-limit";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createFakeOidc } from "../../support/auth";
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
import { createQuestion } from "../../support/questions";
import { createRecordingJobQueue, loadResponseSeams, type ResponseSeams, TEST_RESPONSE_LIMITS } from "../../support/responses";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// Acceptance tests for F11 "answer feedback", api-reveal slice (criterion 3's
// reveal on close, 4, 7's reveal and hide, 8 and the verdicts of 9 as the API
// serves them), written from the acceptance criteria, ADR-011, ADR-010 and
// the shared contract before any implementation. Closing a question whose
// head has revealOnClose set reveals its answer at once; PUT
// /api/sessions/:sessionId/answer-revealed reveals or hides it; and only
// GET /api/participants/me/question, per participant, carries feedback, from
// the version the session pinned. The socket never says which answer is right.
//
// Two replicas (`one`, `two`) answer and tally, as the responses spec builds
// them; two more (`left`, `right`) share Socket.IO through the Redis adapter
// and serve students' sockets, as the realtime spec builds them. Skipped
// when Postgres or Valkey does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("answer feedback reveal acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const BATCH_MS = 150;
const NOT_SIGNED_IN = "Not signed in.";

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

/** Explanations carry this marker, so a payload that leaks one is easy to spot. */
const EXPLANATION_MARKER = "Reasoning-7Q4";

type McqOptionSpec = { text: string; correct: boolean };

/** An MCQ request body from its options, with an explanation and revealOnClose as given. */
function mcqBody(
	prompt: string,
	options: McqOptionSpec[],
	{ allowMultiple = false, explanation = `${EXPLANATION_MARKER}: ${prompt}`, revealOnClose = false } = {},
) {
	return { type: "io.github.m-messer.engageed.mcq" as const, prompt, explanation, revealOnClose, content: { allowMultiple, options } };
}

/** Single choice with three options, the first right. */
const single = (prompt: string, settings: Parameters<typeof mcqBody>[2] = {}) =>
	mcqBody(
		prompt,
		[
			{ text: "Option 1", correct: true },
			{ text: "Option 2", correct: false },
			{ text: "Option 3", correct: false },
		],
		settings,
	);

/** Select-all with four options, the first two right. */
const selectAll = (prompt: string, settings: Parameters<typeof mcqBody>[2] = {}) =>
	mcqBody(
		prompt,
		[
			{ text: "Option 1", correct: true },
			{ text: "Option 2", correct: true },
			{ text: "Option 3", correct: false },
			{ text: "Option 4", correct: false },
		],
		{ ...settings, allowMultiple: true },
	);

/** A poll: three options, none right. */
const poll = (prompt: string, settings: Parameters<typeof mcqBody>[2] = {}) =>
	mcqBody(
		prompt,
		[
			{ text: "Option 1", correct: false },
			{ text: "Option 2", correct: false },
			{ text: "Option 3", correct: false },
		],
		settings,
	);

/**
 * A replace body for a stored MCQ that keeps its option ids, so only what
 * `changes` says differs from the head.
 */
function replaceBody(
	question: McqQuestion,
	changes: { correctIndexes?: number[]; explanation?: string; revealOnClose?: boolean } = {},
) {
	return {
		type: "io.github.m-messer.engageed.mcq" as const,
		prompt: question.prompt,
		explanation: changes.explanation ?? question.explanation,
		revealOnClose: changes.revealOnClose ?? question.revealOnClose,
		content: {
			allowMultiple: question.content.allowMultiple,
			options: question.content.options.map((option, index) => ({
				id: option.id,
				text: option.text,
				correct: changes.correctIndexes === undefined ? option.correct : changes.correctIndexes.includes(index),
			})),
		},
	};
}

/** The student view of a stored MCQ, as the contract defines it. */
const studentView = (question: McqQuestion) => ({
	id: question.id,
	type: "io.github.m-messer.engageed.mcq",
	prompt: question.prompt,
	content: {
		allowMultiple: question.content.allowMultiple,
		options: question.content.options.map(({ id, text }) => ({ id, text })),
	},
});

/** The body of answering `question` with the options at `indexes`. */
const answer = (question: Pick<McqQuestion, "id" | "content">, ...indexes: number[]) => ({
	questionId: question.id,
	answer: { type: "io.github.m-messer.engageed.mcq" as const, optionIds: indexes.map((index) => question.content.options[index].id) },
});

/** The ids of a stored MCQ's right options, in display order. */
const correctIds = (question: McqQuestion) => question.content.options.filter((option) => option.correct).map((option) => option.id);

/** The feedback the contract defines for an MCQ, from the version given. */
const mcqFeedback = (version: McqQuestion, verdict: FeedbackVerdict) => ({
	type: "io.github.m-messer.engageed.mcq",
	verdict,
	explanation: version.explanation,
	correctOptionIds: correctIds(version),
});

/**
 * The session a change or read answered with, strict to the contract, after
 * checking ADR-011's invariant: the phase is null exactly when no question
 * is on screen, and an answer is never revealed without a closed question.
 */
function parsedSession(res: Response, status = 200): Session {
	expect(res.status, res.text).toBe(status);
	const session = sessionResponseSchema.strict().parse(res.body).session;
	expect(session.questionPhase === null, "questionPhase is null exactly when currentQuestionId is").toBe(session.currentQuestionId === null);
	if (session.answerRevealed) {
		expect(session.questionPhase, "revealed only while closed").toBe("closed");
	}
	return session;
}

/** The payload is exactly the contract's state: these seven keys and nothing else. */
function expectExactState(received: unknown, expected: SessionState) {
	expect(sessionStateSchema.strict().parse(received)).toEqual(expected);
	expect(Object.keys(received as object).sort()).toEqual([
		"answerRevealed",
		"currentQuestionId",
		"qa",
		"questionPhase",
		"resultsShown",
		"sessionId",
		"status",
		"updatedAt",
	]);
}

/** The state watchers must be told for a session a change answered with. */
const stateOf = (session: Session): SessionState => ({
	sessionId: session.id,
	status: session.status,
	currentQuestionId: session.currentQuestionId,
	questionPhase: session.questionPhase,
	answerRevealed: session.answerRevealed,
	resultsShown: session.resultsShown,
	updatedAt: session.updatedAt,
	qa: { open: false, slot: false, perMinute: 5 },
});

/**
 * Fails if a socket payload says anything about which answer is right: the
 * words correct, verdict or explanation, an explanation's text, or any
 * option id of the questions given (a state never needs one).
 */
function expectNothingAboutCorrectness(payload: unknown, questions: McqQuestion[]) {
	const text = JSON.stringify(payload);
	expect(text).not.toMatch(/correct/i);
	expect(text).not.toMatch(/verdict/i);
	expect(text).not.toMatch(/explanation/i);
	expect(text).not.toContain(EXPLANATION_MARKER);
	for (const question of questions) {
		for (const option of question.content.options) {
			expect(text, "an option id on the socket").not.toContain(option.id);
		}
	}
}

describe.skipIf(!reachable)("answer feedback reveal acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance-feedback-reveal:${randomBytes(4).toString("hex")}:`;
	const connections: Redis[] = [];
	const replicas: Replica[] = [];
	const watchers: Watcher[] = [];
	const sessionIds: string[] = [];
	const oidc = createFakeOidc();
	const jobs = createRecordingJobQueue();
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let liveSeams: LiveSessionSeams;
	let participantSeams: ParticipantSeams;
	let responseSeams: ResponseSeams;
	let redis: Redis;
	/** Answering and tallying replicas, in-memory Socket.IO. */
	let one: Replica;
	let two: Replica;
	/** Socket replicas sharing Valkey through the Redis adapter, serving students' sockets. */
	let left: Replica;
	let right: Replica;

	/** One API replica as src/index.ts builds it, answering and tallying. */
	const answeringReplica = async () => {
		const connection = createRequestRedisConnection(redisUrl, "acceptance-feedback-reveal");
		connections.push(connection);
		const responseStore = responseSeams.createResponseStore(postgres.db);
		const resultsQueue = responseSeams.createResultsQueue(connection, jobs, { batchMs: BATCH_MS });
		const router = participantSeams.createParticipantsRouter({
			participants: participantSeams.createParticipantStore(postgres.db),
			limiter: createRedisRateLimiter(connection),
			limits: { joinMaxPerIp: 1000, joinWindowSeconds: 300, ...TEST_RESPONSE_LIMITS },
			participantToken: TEST_PARTICIPANT_TOKEN,
			cookie: { secure: false },
			keyPrefix,
			responses: responseStore,
			resultsQueue,
		});
		const startedReplica = await startReplica({
			postgres,
			redisUrl,
			keyPrefix,
			oidc,
			seams: liveSeams,
			connections,
			routers: [{ path: "/api/participants", router }],
			results: { responses: responseStore, resultsQueue },
		});
		replicas.push(startedReplica);
		return startedReplica;
	};

	/** One API replica with the Redis adapter and students' sockets, as the realtime spec builds it. */
	const socketReplica = async () => {
		const startedReplica = await startReplica({
			postgres,
			redisUrl,
			keyPrefix,
			oidc,
			seams: liveSeams,
			connections,
			realtimeRedis: true,
			participants: participantSeams,
		});
		replicas.push(startedReplica);
		return startedReplica;
	};

	beforeAll(async () => {
		liveSeams = await loadLiveSessionSeams();
		participantSeams = await loadParticipantSeams();
		responseSeams = await loadResponseSeams();
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = createRequestRedisConnection(redisUrl, "acceptance-feedback-reveal-check");
		connections.push(redis);
		one = await answeringReplica();
		two = await answeringReplica();
		left = await socketReplica();
		right = await socketReplica();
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

	/** Every version of a question, by number. */
	const versionsOf = (questionId: string) =>
		postgres.db
			.select({ id: questionVersions.id, number: questionVersions.number })
			.from(questionVersions)
			.where(eq(questionVersions.questionId, questionId))
			.orderBy(asc(questionVersions.number));

	/**
	 * The question each session was last asked to put on screen, as the
	 * instructor's page would show it. A close and a reveal name it, as the
	 * page does; a session that never showed one gets an id it does not hold.
	 */
	const onScreen = new Map<string, string | null>();
	const shownOn = (sessionId: string) => onScreen.get(sessionId) ?? randomUUID();
	/** An object body with the question on screen named first, unless it names one itself; any other body as it is. */
	const naming = (sessionId: string, body: unknown) =>
		typeof body === "object" && body !== null && !Array.isArray(body) ? { questionId: shownOn(sessionId), ...body } : body;

	// REST calls, each through whichever replica is given.
	const setRevealed = (target: Replica, sessionId: string, who: SignedInInstructor, body: unknown = { revealed: true }) =>
		http(target).put(`/api/sessions/${sessionId}/answer-revealed`).set("Cookie", who.cookie).send(naming(sessionId, body) as object);
	const closeQuestion = (target: Replica, sessionId: string, who: SignedInInstructor) =>
		http(target).post(`/api/sessions/${sessionId}/close-question`).set("Cookie", who.cookie).send({ questionId: shownOn(sessionId) });
	const setCurrent = (target: Replica, sessionId: string, who: SignedInInstructor, questionId: string | null) => {
		onScreen.set(sessionId, questionId);
		return http(target).put(`/api/sessions/${sessionId}/current-question`).set("Cookie", who.cookie).send({ questionId });
	};
	const end = (target: Replica, sessionId: string, who: SignedInInstructor) =>
		http(target).post(`/api/sessions/${sessionId}/end`).set("Cookie", who.cookie).send({});
	const read = (target: Replica, sessionId: string, who: SignedInInstructor) =>
		http(target).get(`/api/sessions/${sessionId}`).set("Cookie", who.cookie);
	const currentQuestion = (target: Replica, cookie: string) => http(target).get("/api/participants/me/question").set("Cookie", cookie);
	const me = (target: Replica, cookie: string) => http(target).get("/api/participants/me").set("Cookie", cookie);
	const respond = (target: Replica, cookie: string, body: unknown) =>
		http(target).put("/api/participants/me/response").set("Cookie", cookie).send(body as object);
	const replaceQuestion = (target: Replica, who: SignedInInstructor, question: McqQuestion, body: object) =>
		http(target).put(`/api/collections/${question.collectionId}/questions/${question.id}`).set("Cookie", who.cookie).send(body);

	const instructor = (name: string) => signIn(one.app, oidc, name);

	/** A live session of a new collection of `who`'s with these MCQs, the first open unless `open` is false. */
	async function started(
		who: SignedInInstructor,
		inputs: object[] = [single("Which is a vector?"), single("Which is a scalar?")],
		{ open = true, title = "Week 11", through = one }: { open?: boolean; title?: string; through?: Replica } = {},
	) {
		const res = await http(through).post("/api/collections").set("Cookie", who.cookie).send({ title }).expect(201);
		const collection = collectionResponseSchema.parse(res.body).collection;
		const questions: McqQuestion[] = [];
		for (const input of inputs) {
			questions.push((await createQuestion(through.app, who, collection.id, input)) as Question as McqQuestion);
		}
		const startRes = await http(through).post(`/api/collections/${collection.id}/sessions`).set("Cookie", who.cookie).send({});
		let session = parsedSession(startRes, 201);
		sessionIds.push(session.id);
		if (open) {
			session = parsedSession(await setCurrent(through, session.id, who, questions[0].id));
		}
		return { collection, questions, session };
	}

	/** Closes the open question of the session and expects 200; the session it answers with. */
	async function closed(target: Replica, sessionId: string, who: SignedInInstructor) {
		return parsedSession(await closeQuestion(target, sessionId, who));
	}

	/** Reveals (or, with false, hides) the closed question's answer and expects 200; the session it answers with. */
	async function revealed(target: Replica, sessionId: string, who: SignedInInstructor, value = true) {
		return parsedSession(await setRevealed(target, sessionId, who, { revealed: value }));
	}

	/** Joins `session` through `target` as `name`; the participant, the session they see and the cookie to send. */
	async function joined(session: Pick<Session, "joinCode">, name = "Sam", target: Replica = one) {
		const res = await http(target).post("/api/participants").send({ joinCode: session.joinCode, displayName: name });
		expect(res.status, res.text).toBe(201);
		const token = participantToken(res);
		expect(token).toBeDefined();
		return { ...participantSessionResponseSchema.parse(res.body), cookie: `${PARTICIPANT_COOKIE_NAME}=${token}` };
	}

	/** What a participant's GET /me/question answers, strict to the contract. */
	async function shown(target: Replica, cookie: string): Promise<CurrentQuestionResponse> {
		const res = await currentQuestion(target, cookie);
		expect(res.status, res.text).toBe(200);
		return currentQuestionResponseSchema.strict().parse(res.body);
	}

	/** Answers and expects 200. */
	async function answered(cookie: string, body: ReturnType<typeof answer>, target: Replica = one) {
		const res = await respond(target, cookie, body);
		expect(res.status, res.text).toBe(200);
	}

	/** The session a participant sees through GET /api/participants/me. */
	async function mine(target: Replica, cookie: string) {
		const res = await me(target, cookie);
		expect(res.status, res.text).toBe(200);
		return participantSessionResponseSchema.strict().parse(res.body).session;
	}

	async function watching(target: Replica, cookie: string) {
		const socket = await watcher(target.url, { cookie });
		watchers.push(socket);
		return socket;
	}

	describe("criterion 3: closing reveals the answer when the question's revealOnClose is set", () => {
		it("closes a question whose revealOnClose is true with answerRevealed true, and its students get feedback at once", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada, [single("Which is a vector?", { revealOnClose: true })]);
			const sam = await joined(session);
			await answered(sam.cookie, answer(questions[0], 0));

			const after = await closed(one, session.id, ada);

			expect(after).toMatchObject({ currentQuestionId: questions[0].id, questionPhase: "closed", answerRevealed: true });
			expect(Date.parse(after.updatedAt)).toBeGreaterThan(Date.parse(session.updatedAt));
			expect(parsedSession(await read(two, session.id, ada))).toEqual(after);
			expect(await mine(two, sam.cookie)).toMatchObject({ questionPhase: "closed", answerRevealed: true, updatedAt: after.updatedAt });
			expect((await shown(two, sam.cookie)).feedback).toEqual(mcqFeedback(questions[0], "correct"));
		});

		it("closes a question whose revealOnClose is false with answerRevealed false, and no feedback", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada, [single("Which is a vector?", { revealOnClose: false }), single("Which is a scalar?", { revealOnClose: true })]);
			const sam = await joined(session);

			const after = await closed(one, session.id, ada);

			expect(after).toMatchObject({ currentQuestionId: questions[0].id, questionPhase: "closed", answerRevealed: false });
			expect((await shown(one, sam.cookie)).feedback).toBeNull();
			// The other question in the collection reveals on close: it is the closed one's setting that counts.
			parsedSession(await setCurrent(one, session.id, ada, questions[1].id));
			expect(await closed(two, session.id, ada)).toMatchObject({ currentQuestionId: questions[1].id, answerRevealed: true });
		});

		it("reads revealOnClose from the head when the question closes, so toggling it between shows counts without a new version", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada, [single("Which is a vector?", { revealOnClose: false })]);
			const question = questions[0];
			expect(await closed(one, session.id, ada)).toMatchObject({ answerRevealed: false });
			parsedSession(await setCurrent(one, session.id, ada, null));

			const turnedOn = await replaceQuestion(one, ada, question, replaceBody(question, { revealOnClose: true }));
			expect(turnedOn.status, turnedOn.text).toBe(200);
			expect(questionResponseSchema.parse(turnedOn.body).question.revealOnClose).toBe(true);
			parsedSession(await setCurrent(one, session.id, ada, question.id));
			expect(await closed(two, session.id, ada)).toMatchObject({ questionPhase: "closed", answerRevealed: true });
			parsedSession(await setCurrent(one, session.id, ada, null));

			const turnedOff = await replaceQuestion(one, ada, question, replaceBody(question, { revealOnClose: false }));
			expect(turnedOff.status, turnedOff.text).toBe(200);
			parsedSession(await setCurrent(one, session.id, ada, question.id));
			expect(await closed(one, session.id, ada)).toMatchObject({ questionPhase: "closed", answerRevealed: false });

			expect(await versionsOf(question.id)).toHaveLength(1);
		});
	});

	describe("criterion 4: PUT /api/sessions/:sessionId/answer-revealed", () => {
		it("reveals the closed question's answer, 200 { session } with answerRevealed true and updatedAt moved on, then hides it again", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			const closedSession = await closed(one, session.id, ada);

			const shownSession = parsedSession(await setRevealed(two, session.id, ada, { revealed: true }));

			expect(shownSession).toEqual({ ...closedSession, answerRevealed: true, updatedAt: shownSession.updatedAt });
			expect(Date.parse(shownSession.updatedAt)).toBeGreaterThan(Date.parse(closedSession.updatedAt));
			expect(parsedSession(await read(one, session.id, ada))).toEqual(shownSession);

			const hidden = parsedSession(await setRevealed(one, session.id, ada, { revealed: false }));

			expect(hidden).toEqual({ ...closedSession, currentQuestionId: questions[0].id, answerRevealed: false, updatedAt: hidden.updatedAt });
			expect(Date.parse(hidden.updatedAt)).toBeGreaterThan(Date.parse(shownSession.updatedAt));
			expect(parsedSession(await read(two, session.id, ada))).toEqual(hidden);
		});

		it("answers 200 with the session to revealing an answer already revealed and hiding one already hidden", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			await closed(one, session.id, ada);

			expect(await revealed(one, session.id, ada, false)).toMatchObject({ questionPhase: "closed", answerRevealed: false });
			await revealed(one, session.id, ada, true);
			expect(await revealed(two, session.id, ada, true)).toMatchObject({ questionPhase: "closed", answerRevealed: true });
			expect(parsedSession(await read(one, session.id, ada))).toMatchObject({ answerRevealed: true });
			await revealed(one, session.id, ada, false);
			expect(await revealed(two, session.id, ada, false)).toMatchObject({ questionPhase: "closed", answerRevealed: false });
		});

		it("answers 409 { error } while the question on screen is open, revealing or hiding, changing nothing", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session);

			for (const value of [true, false]) {
				expectJsonError(await setRevealed(one, session.id, ada, { revealed: value }), 409);
			}
			expect(parsedSession(await read(two, session.id, ada))).toEqual(session);
			expect((await shown(one, sam.cookie)).feedback).toBeNull();
		});

		it("answers 409 { error } with nothing on screen, before any question opens and after one is cleared, changing nothing", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada, undefined, { open: false });

			for (const value of [true, false]) {
				expectJsonError(await setRevealed(one, session.id, ada, { revealed: value }), 409);
			}
			expect(parsedSession(await read(one, session.id, ada))).toEqual(session);

			parsedSession(await setCurrent(one, session.id, ada, questions[0].id));
			await closed(one, session.id, ada);
			const cleared = parsedSession(await setCurrent(one, session.id, ada, null));
			for (const value of [true, false]) {
				expectJsonError(await setRevealed(two, session.id, ada, { revealed: value }), 409);
			}
			expect(parsedSession(await read(one, session.id, ada))).toEqual(cleared);
		});

		it("answers 409 'This session has ended.' for an ended session, even one ended with its answer revealed, changing nothing", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			await closed(one, session.id, ada);
			await revealed(one, session.id, ada, true);
			const ended = parsedSession(await end(one, session.id, ada));

			for (const value of [true, false]) {
				expectJsonError(await setRevealed(two, session.id, ada, { revealed: value }), 409, SESSION_ENDED);
			}
			expect(parsedSession(await read(one, session.id, ada))).toEqual(ended);
		});

		it("answers 400 { error } to a body without a boolean revealed or the question's UUID, changing nothing", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const closedSession = await closed(one, session.id, ada);

			for (const body of [{}, { revealed: "true" }, { revealed: 1 }, { revealed: null }, { reveal: true }, []]) {
				expectJsonError(await setRevealed(one, session.id, ada, body), 400);
			}
			// Sent as raw JSON, as the helper names the question on screen: supertest sends a bare string as a form, which the guard refuses with 415.
			for (const rawBody of ["null", "true", '"reveal"', '{"revealed":true}', '{"questionId":"not-a-uuid","revealed":true}']) {
				const res = await http(one)
					.put(`/api/sessions/${session.id}/answer-revealed`)
					.set("Cookie", ada.cookie)
					.set("Content-Type", "application/json")
					.send(rawBody);
				expectJsonError(res, 400);
			}
			expect(parsedSession(await read(two, session.id, ada))).toEqual(closedSession);
		});

		it("answers 401 'Not signed in.' signed out and to a participant's cookie, and 415 to a body that is not JSON, changing nothing", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session);
			const closedSession = await closed(one, session.id, ada);
			const url = `/api/sessions/${session.id}/answer-revealed`;

			const body = { questionId: closedSession.currentQuestionId, revealed: true };
			const signedOut = await http(one).put(url).send(body);
			const asParticipant = await http(one).put(url).set("Cookie", sam.cookie).send(body);
			const notJson = await http(one).put(url).set("Cookie", ada.cookie).set("Content-Type", "text/plain").send(JSON.stringify(body));

			expectJsonError(signedOut, 401, NOT_SIGNED_IN);
			expectJsonError(asParticipant, 401, NOT_SIGNED_IN);
			expectJsonError(notJson, 415);
			expect(parsedSession(await read(one, session.id, ada))).toEqual(closedSession);
			expect((await shown(one, sam.cookie)).feedback).toBeNull();
		});

		it("answers with Cache-Control: no-store, like the other session routes", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			await closed(one, session.id, ada);

			const res = await setRevealed(one, session.id, ada, { revealed: true });

			expect(res.status, res.text).toBe(200);
			expect(res.headers["cache-control"]).toBe("no-store");
		});
	});

	describe("criterion 4: another instructor cannot reveal or hide an answer", () => {
		it("gives B the missing-session 404 for revealing A's closed question, identical to an unknown or malformed session, and A's students get no feedback", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { questions, session } = await started(ada);
			const sam = await joined(session);
			await answered(sam.cookie, answer(questions[0], 0));
			const closedSession = await closed(one, session.id, ada);

			const theirs = await setRevealed(two, session.id, bob, { revealed: true });
			const unknown = await setRevealed(two, randomUUID(), bob, { revealed: true });
			const malformed = await setRevealed(two, "abc", bob, { revealed: true });

			expectJsonError(theirs, 404, SESSION_NOT_FOUND);
			expect(snapshot(theirs)).toEqual(snapshot(unknown));
			expect(snapshot(malformed)).toEqual(snapshot(unknown));
			expect(parsedSession(await read(one, session.id, ada))).toEqual(closedSession);
			expect((await shown(one, sam.cookie)).feedback).toBeNull();
		});

		it("gives B the same 404 for hiding A's revealed answer, and it stays revealed", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { questions, session } = await started(ada);
			const sam = await joined(session);
			await closed(one, session.id, ada);
			const shownSession = await revealed(one, session.id, ada, true);

			const theirs = await setRevealed(one, session.id, bob, { revealed: false });
			const unknown = await setRevealed(one, randomUUID(), bob, { revealed: false });

			expectJsonError(theirs, 404, SESSION_NOT_FOUND);
			expect(snapshot(theirs)).toEqual(snapshot(unknown));
			expect(parsedSession(await read(two, session.id, ada))).toEqual(shownSession);
			expect((await shown(two, sam.cookie)).feedback).toEqual(mcqFeedback(questions[0], "unanswered"));
		});

		it("gives B 404, not 409, for A's open question, A's session with nothing on screen, and A's ended session", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const open = await started(ada, undefined, { title: "Open" });
			const blank = await started(ada, undefined, { open: false, title: "Blank" });
			const finished = await started(ada, undefined, { title: "Finished" });
			parsedSession(await end(one, finished.session.id, ada));
			const unknown = await setRevealed(one, randomUUID(), bob, { revealed: true });

			for (const { session } of [open, blank, finished]) {
				const res = await setRevealed(one, session.id, bob, { revealed: true });
				expectJsonError(res, 404, SESSION_NOT_FOUND);
				expect(snapshot(res)).toEqual(snapshot(unknown));
			}
			expect(parsedSession(await read(one, open.session.id, ada))).toEqual(open.session);
		});
	});

	describe("criterion 5: moving on after a reveal clears it", () => {
		it("reopens a revealed question open and not revealed, without feedback, keeping the answer", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			const sam = await joined(session);
			await answered(sam.cookie, answer(questions[0], 1));
			await closed(one, session.id, ada);
			await revealed(one, session.id, ada, true);

			const reopened = parsedSession(await setCurrent(two, session.id, ada, questions[0].id));

			expect(reopened).toMatchObject({ currentQuestionId: questions[0].id, questionPhase: "open", answerRevealed: false });
			expect(await shown(one, sam.cookie)).toEqual({
				question: studentView(questions[0]),
				phase: "open",
				answer: answer(questions[0], 1).answer,
				feedback: null,
			});
			// Closing it again starts hidden: revealOnClose is false, whatever it was before.
			expect(await closed(one, session.id, ada)).toMatchObject({ questionPhase: "closed", answerRevealed: false });
			expect((await shown(two, sam.cookie)).feedback).toBeNull();
		});

		it("opens another question not revealed in place of a revealed one", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			const sam = await joined(session);
			await closed(one, session.id, ada);
			await revealed(one, session.id, ada, true);

			const next = parsedSession(await setCurrent(one, session.id, ada, questions[1].id));

			expect(next).toMatchObject({ currentQuestionId: questions[1].id, questionPhase: "open", answerRevealed: false });
			expect(await shown(two, sam.cookie)).toEqual({ question: studentView(questions[1]), phase: "open", answer: null, feedback: null });
		});

		it("clears a revealed question with null: nothing on screen, not revealed, no feedback", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session);
			await closed(one, session.id, ada);
			await revealed(one, session.id, ada, true);

			const cleared = parsedSession(await setCurrent(one, session.id, ada, null));

			expect(cleared).toMatchObject({ status: "live", currentQuestionId: null, questionPhase: null, answerRevealed: false });
			expect(await shown(two, sam.cookie)).toEqual({ question: null, phase: null, answer: null, feedback: null });
		});

		it("ends a session whose answer is revealed: not revealed, and GET /me/question answers all nulls", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			const sam = await joined(session);
			await answered(sam.cookie, answer(questions[0], 0));
			await closed(one, session.id, ada);
			await revealed(one, session.id, ada, true);

			const ended = parsedSession(await end(two, session.id, ada));

			expect(ended).toMatchObject({ status: "ended", currentQuestionId: null, questionPhase: null, answerRevealed: false });
			for (const target of [one, two]) {
				expect(await shown(target, sam.cookie)).toEqual({ question: null, phase: null, answer: null, feedback: null });
			}
			expect(await mine(one, sam.cookie)).toMatchObject({ status: "ended", questionPhase: null, answerRevealed: false });
		});
	});

	describe("criteria 8 and 9: GET /api/participants/me/question carries feedback only while the answer is revealed", () => {
		it("gives each student of a single-choice question their own verdict, the explanation and the right option, only while revealed", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			const question = questions[0];
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");
			const lee = await joined(session, "Lee");
			await answered(sam.cookie, answer(question, 0));
			await answered(kim.cookie, answer(question, 1), two);
			expect((await shown(one, sam.cookie)).feedback, "no feedback while open").toBeNull();

			await closed(one, session.id, ada);
			for (const person of [sam, kim, lee]) {
				expect((await shown(two, person.cookie)).feedback, "no feedback while closed and hidden").toBeNull();
			}

			await revealed(two, session.id, ada, true);
			for (const target of [one, two]) {
				expect(await shown(target, sam.cookie)).toEqual({
					question: studentView(question),
					phase: "closed",
					answer: answer(question, 0).answer,
					feedback: mcqFeedback(question, "correct"),
				});
				expect(await shown(target, kim.cookie)).toEqual({
					question: studentView(question),
					phase: "closed",
					answer: answer(question, 1).answer,
					feedback: mcqFeedback(question, "incorrect"),
				});
				expect(await shown(target, lee.cookie)).toEqual({
					question: studentView(question),
					phase: "closed",
					answer: null,
					feedback: mcqFeedback(question, "unanswered"),
				});
			}
			expect(question.explanation).toContain(EXPLANATION_MARKER);
			expect(correctIds(question)).toEqual([question.content.options[0].id]);

			await revealed(one, session.id, ada, false);
			for (const person of [sam, kim, lee]) {
				const after = await shown(two, person.cookie);
				expect(after.feedback, "hiding takes the feedback away").toBeNull();
				expect(after.phase).toBe("closed");
			}

			await revealed(one, session.id, ada, true);
			expect((await shown(one, kim.cookie)).feedback).toEqual(mcqFeedback(question, "incorrect"));
		});

		it("grades select-all: exactly the right set is correct, some of it partly correct, none of it incorrect", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada, [selectAll("Which are vectors?")]);
			const question = questions[0];
			const cases: { name: string; indexes: number[] | null; verdict: FeedbackVerdict }[] = [
				{ name: "Exact", indexes: [0, 1], verdict: "correct" },
				{ name: "Half", indexes: [1], verdict: "partlyCorrect" },
				{ name: "Extra", indexes: [0, 1, 2], verdict: "partlyCorrect" },
				{ name: "Mixed", indexes: [0, 3], verdict: "partlyCorrect" },
				{ name: "Wrong", indexes: [2, 3], verdict: "incorrect" },
				{ name: "Silent", indexes: null, verdict: "unanswered" },
			];
			const people = [];
			for (const entry of cases) {
				const person = await joined(session, entry.name);
				if (entry.indexes !== null) {
					await answered(person.cookie, answer(question, ...entry.indexes));
				}
				people.push({ ...entry, person });
			}
			await closed(one, session.id, ada);
			await revealed(one, session.id, ada, true);

			for (const { name, person, verdict } of people) {
				const feedback = (await shown(two, person.cookie)).feedback;
				expect(feedback, name).toEqual(mcqFeedback(question, verdict));
			}
			expect(correctIds(question)).toEqual([question.content.options[0].id, question.content.options[1].id]);
		});

		it("answers a poll's feedback as ungraded with no right options, unanswered for a student who sent nothing, and an empty explanation when it has none", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada, [poll("Which topic next?", { explanation: "" })]);
			const question = questions[0];
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");
			await answered(sam.cookie, answer(question, 2));
			await closed(one, session.id, ada);
			await revealed(one, session.id, ada, true);

			expect((await shown(one, sam.cookie)).feedback).toEqual({ type: "io.github.m-messer.engageed.mcq", verdict: "ungraded", explanation: "", correctOptionIds: [] });
			expect((await shown(two, kim.cookie)).feedback).toEqual({ type: "io.github.m-messer.engageed.mcq", verdict: "unanswered", explanation: "", correctOptionIds: [] });
		});

		it("gives a student who joins after the reveal the feedback too, as unanswered", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			await closed(one, session.id, ada);
			const shownSession = await revealed(one, session.id, ada, true);

			const late = await joined(session, "Late", two);

			expect(late.session).toMatchObject({
				currentQuestionId: questions[0].id,
				questionPhase: "closed",
				answerRevealed: true,
				updatedAt: shownSession.updatedAt,
			});
			expect(await shown(one, late.cookie)).toEqual({
				question: studentView(questions[0]),
				phase: "closed",
				answer: null,
				feedback: mcqFeedback(questions[0], "unanswered"),
			});
		});

		it("carries answerRevealed in GET /api/participants/me as it is revealed and hidden", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session);
			await closed(one, session.id, ada);

			const shownSession = await revealed(one, session.id, ada, true);
			expect(await mine(two, sam.cookie)).toMatchObject({ questionPhase: "closed", answerRevealed: true, updatedAt: shownSession.updatedAt });

			const hidden = await revealed(two, session.id, ada, false);
			expect(await mine(one, sam.cookie)).toMatchObject({ questionPhase: "closed", answerRevealed: false, updatedAt: hidden.updatedAt });
		});

		it("computes feedback from the version the session pinned, not a head edited since to change the right option and the explanation", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			const pinned = questions[0];
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");
			await answered(sam.cookie, answer(pinned, 0));
			await answered(kim.cookie, answer(pinned, 1));
			await closed(one, session.id, ada);
			parsedSession(await setCurrent(one, session.id, ada, null));

			const editedExplanation = `${EXPLANATION_MARKER}: edited so that the second option is the one`;
			const edit = await replaceQuestion(one, ada, pinned, replaceBody(pinned, { correctIndexes: [1], explanation: editedExplanation }));
			expect(edit.status, edit.text).toBe(200);
			const head = questionResponseSchema.parse(edit.body).question as McqQuestion;
			expect(head.content.options.map((option) => option.id)).toEqual(pinned.content.options.map((option) => option.id));
			expect(correctIds(head)).toEqual([pinned.content.options[1].id]);
			expect(head.explanation).toBe(editedExplanation);

			// Answered in this session, so the reopen keeps the pinned version (ADR-010).
			parsedSession(await setCurrent(one, session.id, ada, pinned.id));
			await closed(one, session.id, ada);
			await revealed(two, session.id, ada, true);

			expect(await shown(one, sam.cookie)).toEqual({
				question: studentView(pinned),
				phase: "closed",
				answer: answer(pinned, 0).answer,
				feedback: mcqFeedback(pinned, "correct"),
			});
			expect(await shown(two, kim.cookie)).toEqual({
				question: studentView(pinned),
				phase: "closed",
				answer: answer(pinned, 1).answer,
				feedback: mcqFeedback(pinned, "incorrect"),
			});
		});

		it("gives each student only their own answer and verdict, never another student's", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");
			await answered(sam.cookie, answer(questions[0], 0));
			await answered(kim.cookie, answer(questions[0], 2));
			await closed(one, session.id, ada);
			await revealed(one, session.id, ada, true);

			const samRes = await currentQuestion(one, sam.cookie);
			expect(samRes.status, samRes.text).toBe(200);
			expect(currentQuestionResponseSchema.strict().safeParse(samRes.body).success, samRes.text).toBe(true);
			expect(samRes.text).not.toContain("Kim");
			expect(samRes.text).not.toContain(kim.participant.id);
			expect(samRes.body.answer).toEqual(answer(questions[0], 0).answer);
			expect(samRes.body.feedback.verdict).toBe("correct");
		});
	});

	describe("criterion 7: revealing and hiding push session:state, and nothing about the answer reaches the socket", () => {
		it("tells instructors and students on both replicas when the answer is revealed and hidden, through Valkey, with exactly the seven keys", async () => {
			const ada = await signIn(left.app, oidc, "Ada");
			const { questions, session } = await started(ada, undefined, { through: left });
			const sam = await joined(session, "Sam", left);
			const studentLeft = await watching(left, sam.cookie);
			const studentRight = await watching(right, sam.cookie);
			const instructorLeft = await watching(left, ada.cookie);
			const instructorRight = await watching(right, ada.cookie);
			expect((await studentLeft.studentWatch()).ok).toBe(true);
			expect((await studentRight.studentWatch()).ok).toBe(true);
			expect((await instructorLeft.watch(session.id)).ok).toBe(true);
			expect((await instructorRight.watch(session.id)).ok).toBe(true);
			const everyone = [studentLeft, studentRight, instructorLeft, instructorRight];
			let pending = everyone.map((socket) => socket.nextState());
			await closed(left, session.id, ada);
			await Promise.all(pending);

			for (const value of [true, false]) {
				pending = everyone.map((socket) => socket.nextState());
				const after = await revealed(right, session.id, ada, value);
				for (const received of await Promise.all(pending)) {
					expectExactState(received, {
						sessionId: session.id,
						status: "live",
						currentQuestionId: questions[0].id,
						questionPhase: "closed",
						answerRevealed: value,
						resultsShown: false,
						updatedAt: after.updatedAt,
						qa: { open: false, slot: false, perMinute: 5 },
					});
					expectNothingAboutCorrectness(received, questions);
				}
			}
		});

		it("pushes answerRevealed true when a question that reveals on close closes", async () => {
			const ada = await signIn(left.app, oidc, "Ada");
			const { questions, session } = await started(ada, [single("Which is a vector?", { revealOnClose: true })], { through: left });
			const sam = await joined(session, "Sam", left);
			const student = await watching(right, sam.cookie);
			expect((await student.studentWatch()).ok).toBe(true);

			const pending = student.nextState();
			const after = await closed(left, session.id, ada);

			const received = await pending;
			expectExactState(received, stateOf(after));
			expect(received).toMatchObject({ questionPhase: "closed", answerRevealed: true });
			expectNothingAboutCorrectness(received, questions);
		});

		it("never puts correctness on the socket: every push across close, reveal, hide, reopen and end, and the acks of sockets that watch after the reveal", async () => {
			const ada = await signIn(left.app, oidc, "Ada");
			const { questions, session } = await started(ada, [single("Which is a vector?", { revealOnClose: true }), selectAll("Which are vectors?")], {
				through: left,
			});
			const sam = await joined(session, "Sam", left);
			const student = await watching(right, sam.cookie);
			const teacher = await watching(left, ada.cookie);
			expect((await student.studentWatch()).ok).toBe(true);
			expect((await teacher.watch(session.id)).ok).toBe(true);

			const moves: (() => Promise<Response>)[] = [
				() => closeQuestion(left, session.id, ada),
				() => setRevealed(right, session.id, ada, { revealed: false }),
				() => setRevealed(left, session.id, ada, { revealed: true }),
				() => setCurrent(right, session.id, ada, questions[1].id),
				() => closeQuestion(left, session.id, ada),
				() => setRevealed(left, session.id, ada, { revealed: true }),
			];
			for (const move of moves) {
				const pending = [student.nextState(), teacher.nextState()];
				const after = parsedSession(await move());
				for (const received of await Promise.all(pending)) {
					expectExactState(received, stateOf(after));
				}
			}
			const lateTeacher = await watching(right, ada.cookie);
			const lateStudent = await watching(left, sam.cookie);
			const teacherAck = watchSessionAckSchema.parse(await lateTeacher.watch(session.id));
			const studentAck = watchSessionAckSchema.parse(await lateStudent.studentWatch());
			const pending = [student.nextState(), teacher.nextState()];
			const ended = parsedSession(await end(right, session.id, ada));
			for (const received of await Promise.all(pending)) {
				expectExactState(received, stateOf(ended));
			}

			expect(student.states.map((state) => [state.currentQuestionId, state.questionPhase, state.answerRevealed])).toEqual([
				[questions[0].id, "closed", true],
				[questions[0].id, "closed", false],
				[questions[0].id, "closed", true],
				[questions[1].id, "open", false],
				[questions[1].id, "closed", false],
				[questions[1].id, "closed", true],
				[null, null, false],
			]);
			expect(teacherAck.ok).toBe(true);
			expect(studentAck.ok).toBe(true);
			expect((studentAck as { state: SessionState }).state).toMatchObject({ questionPhase: "closed", answerRevealed: true });
			for (const payload of [...student.states, ...teacher.states, teacherAck, studentAck]) {
				expectNothingAboutCorrectness(payload, questions);
			}
		});

		it("pushes nothing for a refused reveal: another instructor's, a body without a boolean, or one while the question is open", async () => {
			const ada = await signIn(left.app, oidc, "Ada");
			const bob = await signIn(left.app, oidc, "Bob");
			const { session } = await started(ada, undefined, { through: left });
			const sam = await joined(session, "Sam", left);
			const student = await watching(right, sam.cookie);
			const teacher = await watching(left, ada.cookie);
			expect((await student.studentWatch()).ok).toBe(true);
			expect((await teacher.watch(session.id)).ok).toBe(true);

			expect((await setRevealed(left, session.id, ada, { revealed: true })).status).toBe(409);
			const pending = [student.nextState(), teacher.nextState()];
			await closed(left, session.id, ada);
			await Promise.all(pending);
			expect((await setRevealed(right, session.id, bob, { revealed: true })).status).toBe(404);
			expect((await setRevealed(left, session.id, ada, { revealed: "yes" })).status).toBe(400);
			await quietPeriod();

			expect(student.states).toHaveLength(1);
			expect(teacher.states).toHaveLength(1);
			expect(student.states[0]).toMatchObject({ questionPhase: "closed", answerRevealed: false });
		});
	});
});
