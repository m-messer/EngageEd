import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { and, asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Response } from "supertest";
import type { Redis } from "ioredis";
import { collectionResponseSchema, currentQuestionResponseSchema, errorResponseSchema, participantSessionResponseSchema, type QuestionEnvelope as Question, QUESTION_CLOSED, questionResultsResponseSchema, sessionResponseSchema, sessionStateSchema, type Session, type SessionState, watchSessionAckSchema } from "@engageed/shared";
import { type McqQuestion } from "@engageed/plugin-mcq";
import { type NewSession, questionVersions, responses, schema, sessionQuestions, sessions, touchUpdatedAt } from "@engageed/db";
import { QUESTION_OPEN_NO_DELETE, QUESTION_OPEN_NO_EDIT } from "../../../src/routes/questions";
import { SESSION_ENDED, SESSION_NOT_FOUND } from "../../../src/routes/sessions";
import { driverError } from "../../../src/services/pg-errors";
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
import { createQuestion, mcqInput } from "../../support/questions";
import { createRecordingJobQueue, loadResponseSeams, type ResponseSeams, TEST_RESPONSE_LIMITS } from "../../support/responses";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// Acceptance tests for F11 "answer feedback", api-close slice (criteria 3
// without the reveal, 5, 6, 7 and the phase of 8), written from the
// acceptance criteria, ADR-011, ADR-009 and the shared contract before any
// implementation. A question on screen is open or closed: closing keeps it
// on screen and refuses answers, opening makes it open again, null clears
// the screen. Revealing, revealOnClose true and feedback are the api-reveal
// slice's, so every question here has revealOnClose false and the tests only
// check that its answer is not revealed.
//
// Two replicas (`one`, `two`) answer and tally, as the responses spec builds
// them; two more (`left`, `right`) share Socket.IO through the Redis adapter
// and serve students' sockets, as the realtime spec builds them. The
// database checks use ADR-011's columns sessions.question_closed and
// sessions.answer_revealed through Drizzle (`questionClosed`,
// `answerRevealed`); until the schema has them, those writes are cast past
// the types and Drizzle leaves them out, so the checks fail on behaviour.
// Skipped when Postgres or Valkey does not answer, unless
// REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("answer feedback close acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const BATCH_MS = 150;
/** How long a held transaction is left open while requests queue behind it. */
const HOLD_MS = 400;
const NOT_SIGNED_IN = "Not signed in.";
/** Postgres check_violation and not_null_violation. */
const CHECK_VIOLATION = "23514";
const NOT_NULL_VIOLATION = "23502";

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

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

/** An MCQ request body with three options, the first correct, which never reveals its answer on close. */
const mcq = (prompt: string) => ({ ...mcqInput(prompt, 3), revealOnClose: false });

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
 * A write of the session row's ADR-011 flags, beside any current question
 * and with updated_at moved as every update must. The values are cast
 * because the columns are not in the Drizzle schema until this slice adds
 * them; Drizzle drops a key it does not know, so before then the write only
 * touches updated_at and the database refuses nothing.
 */
type FlagWrite = { questionClosed?: boolean | null; answerRevealed?: boolean | null; currentQuestionId?: string | null };
const flagValues = (flags: FlagWrite) => {
	const values: Record<string, unknown> = { ...flags, updatedAt: touchUpdatedAt(sessions) };
	return values as Partial<NewSession>;
};

describe.skipIf(!reachable)("answer feedback close acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance-feedback-close:${randomBytes(4).toString("hex")}:`;
	const connections: Redis[] = [];
	const replicas: Replica[] = [];
	const watchers: Watcher[] = [];
	const sessionIds: string[] = [];
	/** Transactions a test holds open; rolled back after each test, so a failing one never blocks the next. */
	const heldClients: Client[] = [];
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
		const connection = createRequestRedisConnection(redisUrl, "acceptance-feedback-close");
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
		redis = createRequestRedisConnection(redisUrl, "acceptance-feedback-close-check");
		connections.push(redis);
		one = await answeringReplica();
		two = await answeringReplica();
		left = await socketReplica();
		right = await socketReplica();
	});

	afterEach(async () => {
		for (const held of watchers.splice(0)) {
			held.close();
		}
		for (const client of heldClients.splice(0)) {
			await heldDb(client).execute(sql`rollback`).catch(() => undefined);
			await client.end().catch(() => undefined);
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

	/** A Drizzle database on one held connection, so its statements run in that connection's transaction. */
	const heldDb = (client: Client) => drizzle(client, { schema });

	/** A connection with a transaction begun, which afterEach rolls back if the test does not finish it. */
	async function heldTransaction() {
		const client = new Client({ connectionString: database.url });
		await client.connect();
		heldClients.push(client);
		// Left open across requests, so it cannot be a db.transaction callback.
		await heldDb(client).execute(sql`begin`);
		return client;
	}

	async function finishHeld(client: Client, how: "commit" | "rollback") {
		heldClients.splice(heldClients.indexOf(client), 1);
		await heldDb(client).execute(how === "commit" ? sql`commit` : sql`rollback`);
		await client.end();
	}

	/**
	 * An answer in flight, left open: it holds the session row FOR SHARE while
	 * the question is open, as ADR-009's write does, and has inserted its row
	 * on the version the session pins.
	 */
	async function answeringTransaction(session: Session, question: McqQuestion, participantId: string, optionIndex: number) {
		const [pin] = await postgres.db
			.select({ question_version_id: sessionQuestions.questionVersionId })
			.from(sessionQuestions)
			.where(and(eq(sessionQuestions.sessionId, session.id), eq(sessionQuestions.questionId, question.id)));
		expect(pin, "the open pinned a version").toBeDefined();
		const client = await heldTransaction();
		const locked = await heldDb(client)
			.select({ id: sessions.id })
			.from(sessions)
			.where(and(eq(sessions.id, session.id), eq(sessions.status, "live"), eq(sessions.currentQuestionId, question.id)))
			.for("share");
		expect(locked.length, "the question is on screen while the answer is in flight").toBe(1);
		await heldDb(client)
			.insert(responses)
			.values({
				sessionId: session.id,
				collectionId: session.collectionId,
				participantId,
				questionId: question.id,
				questionVersionId: pin.question_version_id,
				answer: answer(question, optionIndex).answer,
			});
		return { finish: (how: "commit" | "rollback") => finishHeld(client, how) };
	}

	/**
	 * A close in flight, left open: it holds the session row FOR UPDATE and
	 * has set question_closed, as a close does before it commits.
	 */
	async function closingTransaction(sessionId: string) {
		const client = await heldTransaction();
		await heldDb(client).select({ id: sessions.id }).from(sessions).where(eq(sessions.id, sessionId)).for("update");
		await heldDb(client).update(sessions).set(flagValues({ questionClosed: true })).where(eq(sessions.id, sessionId));
		return { finish: (how: "commit" | "rollback") => finishHeld(client, how) };
	}

	/** Runs `statement` and returns the Postgres error code it fails with, or undefined if it succeeds. */
	async function failureCode(statement: () => PromiseLike<unknown>): Promise<string | undefined> {
		try {
			await statement();
			return undefined;
		} catch (error) {
			return (driverError(error) as { code?: string }).code;
		}
	}

	/** Writes ADR-011's flags (and any current question) on the session row. */
	const writeFlags = (sessionId: string, flags: FlagWrite) =>
		postgres.db.update(sessions).set(flagValues(flags)).where(eq(sessions.id, sessionId));

	/** Every stored response of a session, as plain values. */
	const responsesOf = (sessionId: string) =>
		postgres.db
			.select({
				participant_id: responses.participantId,
				question_id: responses.questionId,
				answer: responses.answer,
				updated_at: responses.updatedAt,
			})
			.from(responses)
			.where(eq(responses.sessionId, sessionId))
			.orderBy(asc(responses.participantId), asc(responses.questionId));

	/** Every version of a question, by number. */
	const versionsOf = (questionId: string) =>
		postgres.db
			.select({ id: questionVersions.id, number: questionVersions.number })
			.from(questionVersions)
			.where(eq(questionVersions.questionId, questionId))
			.orderBy(asc(questionVersions.number));

	/**
	 * The question each session was last asked to put on screen, as the
	 * instructor's page would show it. A close names it by default, as the page
	 * does; a session that never showed one gets an id it does not hold.
	 */
	const onScreen = new Map<string, string | null>();
	const shownOn = (sessionId: string) => onScreen.get(sessionId) ?? randomUUID();

	// REST calls, each through whichever replica is given.
	const closeQuestion = (target: Replica, sessionId: string, who: SignedInInstructor, body: unknown = { questionId: shownOn(sessionId) }) =>
		http(target).post(`/api/sessions/${sessionId}/close-question`).set("Cookie", who.cookie).send(body as object);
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
	const results = (target: Replica, who: SignedInInstructor, sessionId: string, questionId: string) =>
		http(target).get(`/api/sessions/${sessionId}/questions/${questionId}/results`).set("Cookie", who.cookie);

	const instructor = (name: string) => signIn(one.app, oidc, name);

	/** A live session of a new collection of `who`'s with these MCQs, the first open unless `open` is false. */
	async function started(
		who: SignedInInstructor,
		inputs: object[] = [mcq("Which is a vector?"), mcq("Which is a scalar?")],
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

	/** Joins `session` through `target` as `name`; the participant, the session they see and the cookie to send. */
	async function joined(session: Pick<Session, "joinCode">, name = "Sam", target: Replica = one) {
		const res = await http(target).post("/api/participants").send({ joinCode: session.joinCode, displayName: name });
		expect(res.status, res.text).toBe(201);
		const token = participantToken(res);
		expect(token).toBeDefined();
		return { ...participantSessionResponseSchema.parse(res.body), cookie: `${PARTICIPANT_COOKIE_NAME}=${token}` };
	}

	/** What a participant's GET /me/question answers, strict to the contract. */
	async function shown(target: Replica, cookie: string) {
		const res = await currentQuestion(target, cookie);
		expect(res.status, res.text).toBe(200);
		return currentQuestionResponseSchema.strict().parse(res.body);
	}

	/** The owner's tally of a question in the session. */
	async function tallied(who: SignedInInstructor, sessionId: string, questionId: string) {
		const res = await results(one, who, sessionId, questionId);
		expect(res.status, res.text).toBe(200);
		return questionResultsResponseSchema.parse(res.body).results;
	}

	async function watching(target: Replica, cookie: string) {
		const socket = await watcher(target.url, { cookie });
		watchers.push(socket);
		return socket;
	}

	describe("criterion 3: POST /api/sessions/:sessionId/close-question", () => {
		it("closes the open question and keeps it on screen: 200 { session } with questionPhase closed, not revealed, updatedAt moved on", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);

			const res = await closeQuestion(one, session.id, ada);

			const after = parsedSession(res);
			expect(after).toEqual({
				...session,
				currentQuestionId: questions[0].id,
				questionPhase: "closed",
				answerRevealed: false,
				updatedAt: after.updatedAt,
			});
			expect(Date.parse(after.updatedAt)).toBeGreaterThan(Date.parse(session.updatedAt));
			expect(parsedSession(await read(two, session.id, ada))).toEqual(after);
		});

		it("answers 409 { error } when no question is on screen: before any opens and after null cleared it, changing nothing", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada, undefined, { open: false });

			expectJsonError(await closeQuestion(one, session.id, ada), 409);
			expect(parsedSession(await read(one, session.id, ada))).toEqual(session);

			parsedSession(await setCurrent(one, session.id, ada, questions[0].id));
			const cleared = parsedSession(await setCurrent(one, session.id, ada, null));
			expectJsonError(await closeQuestion(two, session.id, ada), 409);
			expect(parsedSession(await read(one, session.id, ada))).toEqual(cleared);
		});

		it("answers 409 { error } to closing a question that is already closed, changing nothing", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const first = await closed(one, session.id, ada);

			expectJsonError(await closeQuestion(two, session.id, ada), 409);
			expect(parsedSession(await read(one, session.id, ada))).toEqual(first);
		});

		it("lets exactly one of two closes racing across both replicas through, and the other answers 409", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);

			const outcomes = await Promise.all([closeQuestion(one, session.id, ada), closeQuestion(two, session.id, ada)]);

			expect(outcomes.map((res) => res.status).sort()).toEqual([200, 409]);
			const winner = outcomes.find((res) => res.status === 200) as Response;
			const loser = outcomes.find((res) => res.status === 409) as Response;
			expectJsonError(loser, 409);
			expect(parsedSession(winner)).toMatchObject({ currentQuestionId: questions[0].id, questionPhase: "closed" });
			expect(parsedSession(await read(one, session.id, ada))).toEqual(parsedSession(winner));
		});

		it("answers 409 'This session has ended.' for an ended session, changing nothing", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const ended = parsedSession(await end(one, session.id, ada));

			expectJsonError(await closeQuestion(one, session.id, ada), 409, SESSION_ENDED);
			expect(parsedSession(await read(two, session.id, ada))).toEqual(ended);
		});

		it("answers 400 { error } to a body without the question's UUID or with other keys, changing nothing", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);

			for (const body of [{}, { questionId: "not-a-uuid" }, { questionId: session.currentQuestionId, revealed: true }, { revealed: true }, []]) {
				expectJsonError(await closeQuestion(one, session.id, ada, body), 400);
			}
			// Sent as raw JSON: supertest sends a bare string as a form, which the guard refuses with 415.
			for (const rawBody of ["null", '"close"']) {
				const response = await http(one)
					.post(`/api/sessions/${session.id}/close-question`)
					.set("Cookie", ada.cookie)
					.set("Content-Type", "application/json")
					.send(rawBody);
				expectJsonError(response, 400);
			}
			expect(parsedSession(await read(two, session.id, ada))).toEqual(session);
		});

		it("answers 401 'Not signed in.' signed out and to a participant's cookie, and 415 to a body that is not JSON, changing nothing", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session);

			const body = { questionId: session.currentQuestionId };
			const signedOut = await http(one).post(`/api/sessions/${session.id}/close-question`).send(body);
			const asParticipant = await http(one).post(`/api/sessions/${session.id}/close-question`).set("Cookie", sam.cookie).send(body);
			const notJson = await http(one)
				.post(`/api/sessions/${session.id}/close-question`)
				.set("Cookie", ada.cookie)
				.set("Content-Type", "text/plain")
				.send(JSON.stringify(body));

			expectJsonError(signedOut, 401, NOT_SIGNED_IN);
			expectJsonError(asParticipant, 401, NOT_SIGNED_IN);
			expectJsonError(notJson, 415);
			expect(parsedSession(await read(one, session.id, ada))).toEqual(session);
		});

		it("answers with Cache-Control: no-store, like the other session routes", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);

			const res = await closeQuestion(one, session.id, ada);

			expect(res.status, res.text).toBe(200);
			expect(res.headers["cache-control"]).toBe("no-store");
		});
	});

	describe("criterion 3: another instructor cannot close a question", () => {
		it("gives B the missing-session 404 for closing A's open question, identical to an unknown session, and A's session and answers are unchanged", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { questions, session } = await started(ada);
			const sam = await joined(session);
			expect((await respond(one, sam.cookie, answer(questions[0], 0))).status).toBe(200);
			const rowsBefore = await responsesOf(session.id);

			const theirs = await closeQuestion(two, session.id, bob);
			const unknown = await closeQuestion(two, randomUUID(), bob);
			const malformed = await closeQuestion(two, "abc", bob);

			expectJsonError(theirs, 404, SESSION_NOT_FOUND);
			expect(snapshot(theirs)).toEqual(snapshot(unknown));
			expect(snapshot(malformed)).toEqual(snapshot(unknown));
			expect(parsedSession(await read(one, session.id, ada))).toEqual(session);
			expect(await responsesOf(session.id)).toEqual(rowsBefore);
			// Still open: Sam can still change the answer.
			expect((await respond(two, sam.cookie, answer(questions[0], 1))).status).toBe(200);
		});

		it("gives B 404, not 409, for A's ended session and for A's session with nothing on screen", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const blank = await started(ada, undefined, { open: false, title: "Blank" });
			const finished = await started(ada, undefined, { title: "Finished" });
			parsedSession(await end(one, finished.session.id, ada));
			const unknown = await closeQuestion(one, randomUUID(), bob);

			for (const res of [await closeQuestion(one, blank.session.id, bob), await closeQuestion(one, finished.session.id, bob)]) {
				expectJsonError(res, 404, SESSION_NOT_FOUND);
				expect(snapshot(res)).toEqual(snapshot(unknown));
			}
		});

		it("gives B the same 404 for A's already closed question, and A's closed session is unchanged", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { session } = await started(ada);
			const after = await closed(one, session.id, ada);

			const theirs = await closeQuestion(two, session.id, bob);
			const unknown = await closeQuestion(two, randomUUID(), bob);

			expectJsonError(theirs, 404, SESSION_NOT_FOUND);
			expect(snapshot(theirs)).toEqual(snapshot(unknown));
			expect(parsedSession(await read(one, session.id, ada))).toEqual(after);
		});
	});

	describe("criterion 5: opening, clearing and ending after a close", () => {
		it("reopens the closed question open and not revealed, keeping its answers, and takes answers again", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			const sam = await joined(session);
			expect((await respond(one, sam.cookie, answer(questions[0], 1))).status).toBe(200);
			const closedSession = await closed(one, session.id, ada);

			const reopened = parsedSession(await setCurrent(two, session.id, ada, questions[0].id));

			expect(reopened).toMatchObject({ currentQuestionId: questions[0].id, questionPhase: "open", answerRevealed: false });
			expect(Date.parse(reopened.updatedAt)).toBeGreaterThan(Date.parse(closedSession.updatedAt));
			expect(await shown(two, sam.cookie)).toEqual({
				question: studentView(questions[0]),
				phase: "open",
				answer: answer(questions[0], 1).answer,
				feedback: null,
			});
			expect((await tallied(ada, session.id, questions[0].id)).responseCount).toBe(1);
			expect((await respond(one, sam.cookie, answer(questions[0], 2))).status).toBe(200);
			expect((await shown(one, sam.cookie)).answer).toEqual(answer(questions[0], 2).answer);
			expect(await versionsOf(questions[0].id)).toHaveLength(1);
		});

		it("opens another question open and not revealed in place of the closed one", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			await closed(one, session.id, ada);

			const next = parsedSession(await setCurrent(one, session.id, ada, questions[1].id));

			expect(next).toMatchObject({ currentQuestionId: questions[1].id, questionPhase: "open", answerRevealed: false });
			expect(parsedSession(await read(two, session.id, ada))).toEqual(next);
		});

		it("clears the screen with null after a close: currentQuestionId and questionPhase null, not revealed", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session);
			await closed(one, session.id, ada);

			const cleared = parsedSession(await setCurrent(one, session.id, ada, null));

			expect(cleared).toMatchObject({ status: "live", currentQuestionId: null, questionPhase: null, answerRevealed: false });
			expect(await shown(two, sam.cookie)).toEqual({ question: null, phase: null, answer: null, feedback: null });
		});

		it("ends a session whose question is closed: ended, nothing on screen, phase null, not revealed", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session);
			await closed(one, session.id, ada);

			const ended = parsedSession(await end(two, session.id, ada));

			expect(ended).toMatchObject({ status: "ended", currentQuestionId: null, questionPhase: null, answerRevealed: false });
			expect(await shown(one, sam.cookie)).toEqual({ question: null, phase: null, answer: null, feedback: null });
		});

		it("clears both flags when a closed and revealed question is cleared, replaced by another, or its session ends", async () => {
			// Revealing has its own route in the next slice, so the row is set to
			// closed and revealed directly, as that route will leave it.
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			await writeFlags(session.id, { questionClosed: true, answerRevealed: true });
			expect(parsedSession(await read(one, session.id, ada))).toMatchObject({
				currentQuestionId: questions[0].id,
				questionPhase: "closed",
				answerRevealed: true,
			});

			const cleared = parsedSession(await setCurrent(one, session.id, ada, null));
			expect(cleared).toMatchObject({ currentQuestionId: null, questionPhase: null, answerRevealed: false });

			parsedSession(await setCurrent(one, session.id, ada, questions[0].id));
			await writeFlags(session.id, { questionClosed: true, answerRevealed: true });
			const replaced = parsedSession(await setCurrent(one, session.id, ada, questions[1].id));
			expect(replaced).toMatchObject({ currentQuestionId: questions[1].id, questionPhase: "open", answerRevealed: false });

			await writeFlags(session.id, { questionClosed: true, answerRevealed: true });
			const reopened = parsedSession(await setCurrent(one, session.id, ada, questions[1].id));
			expect(reopened).toMatchObject({ currentQuestionId: questions[1].id, questionPhase: "open", answerRevealed: false });

			await writeFlags(session.id, { questionClosed: true, answerRevealed: true });
			const ended = parsedSession(await end(one, session.id, ada));
			expect(ended).toMatchObject({ status: "ended", currentQuestionId: null, questionPhase: null, answerRevealed: false });
		});

		it("keeps questionPhase null exactly when currentQuestionId is, through every move", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada, undefined, { open: false });
			const seen: Session[] = [session];

			seen.push(parsedSession(await setCurrent(one, session.id, ada, questions[0].id)));
			seen.push(await closed(one, session.id, ada));
			seen.push(parsedSession(await setCurrent(one, session.id, ada, questions[0].id)));
			seen.push(await closed(two, session.id, ada));
			seen.push(parsedSession(await setCurrent(one, session.id, ada, questions[1].id)));
			seen.push(await closed(one, session.id, ada));
			seen.push(parsedSession(await setCurrent(two, session.id, ada, null)));
			seen.push(parsedSession(await setCurrent(one, session.id, ada, questions[1].id)));
			seen.push(parsedSession(await end(one, session.id, ada)));

			expect(seen.map(({ currentQuestionId, questionPhase }) => [currentQuestionId, questionPhase])).toEqual([
				[null, null],
				[questions[0].id, "open"],
				[questions[0].id, "closed"],
				[questions[0].id, "open"],
				[questions[0].id, "closed"],
				[questions[1].id, "open"],
				[questions[1].id, "closed"],
				[null, null],
				[questions[1].id, "open"],
				[null, null],
			]);
			for (const [index, later] of seen.slice(1).entries()) {
				expect(Date.parse(later.updatedAt), `move ${index + 1}`).toBeGreaterThan(Date.parse(seen[index].updatedAt));
			}
		});
	});

	describe("ADR-011 data: the session row's flags and their checks", () => {
		it("refuses, in the database, a closed question with nothing on screen, a revealed answer of an open question, and a null flag", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const blank = await started(ada, undefined, { open: false, title: "Blank" });

			const closedWithNothing = await failureCode(() => writeFlags(blank.session.id, { questionClosed: true }));
			const clearedWhileClosed = await failureCode(async () => {
				await writeFlags(session.id, { questionClosed: true });
				await writeFlags(session.id, { currentQuestionId: null });
			});
			await writeFlags(session.id, { questionClosed: false });
			const revealedWhileOpen = await failureCode(() => writeFlags(session.id, { answerRevealed: true }));
			const revealedWithNothing = await failureCode(() => writeFlags(blank.session.id, { answerRevealed: true }));
			const nullClosed = await failureCode(() => writeFlags(session.id, { questionClosed: null }));
			const nullRevealed = await failureCode(() => writeFlags(session.id, { answerRevealed: null }));

			expect(closedWithNothing).toBe(CHECK_VIOLATION);
			expect(clearedWhileClosed).toBe(CHECK_VIOLATION);
			expect(revealedWhileOpen).toBe(CHECK_VIOLATION);
			expect(revealedWithNothing).toBe(CHECK_VIOLATION);
			expect(nullClosed).toBe(NOT_NULL_VIOLATION);
			expect(nullRevealed).toBe(NOT_NULL_VIOLATION);
		});

		it("lets the row be closed while a question is on screen, revealed while closed, and cleared all at once", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);

			expect(await failureCode(() => writeFlags(session.id, { questionClosed: true }))).toBeUndefined();
			expect(parsedSession(await read(one, session.id, ada))).toMatchObject({
				currentQuestionId: questions[0].id,
				questionPhase: "closed",
				answerRevealed: false,
			});
			expect(await failureCode(() => writeFlags(session.id, { answerRevealed: true }))).toBeUndefined();
			expect(
				await failureCode(() => writeFlags(session.id, { currentQuestionId: null, questionClosed: false, answerRevealed: false })),
			).toBeUndefined();
			expect(parsedSession(await read(one, session.id, ada))).toMatchObject({ currentQuestionId: null, questionPhase: null, answerRevealed: false });
		});
	});

	describe("criterion 6: a closed question takes no answers", () => {
		it("answers 409 QUESTION_CLOSED to a first answer after the close, and stores nothing", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			const sam = await joined(session);
			await closed(one, session.id, ada);

			for (const target of [one, two]) {
				expectJsonError(await respond(target, sam.cookie, answer(questions[0], 0)), 409, QUESTION_CLOSED);
			}
			expect(await responsesOf(session.id)).toEqual([]);
			expect((await tallied(ada, session.id, questions[0].id)).responseCount).toBe(0);
		});

		it("refuses a change after the close and keeps the answer sent while it was open, row untouched", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			const sam = await joined(session);
			expect((await respond(one, sam.cookie, answer(questions[0], 1))).status).toBe(200);
			const before = await responsesOf(session.id);
			await closed(two, session.id, ada);

			expectJsonError(await respond(two, sam.cookie, answer(questions[0], 2)), 409, QUESTION_CLOSED);

			expect(await responsesOf(session.id)).toEqual(before);
			expect((await shown(one, sam.cookie)).answer).toEqual(answer(questions[0], 1).answer);
		});

		it("answers 409 QUESTION_CLOSED to a student who joins after the close and answers", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			await closed(one, session.id, ada);
			const late = await joined(session, "Late");

			expectJsonError(await respond(one, late.cookie, answer(questions[0], 0)), 409, QUESTION_CLOSED);
			expect(await responsesOf(session.id)).toEqual([]);
		});

		describe("a close racing an answer", () => {
			it("waits for an answer already holding the session row, and that answer is stored and counted", async () => {
				const ada = await instructor("Ada");
				const { questions, session } = await started(ada);
				const sam = await joined(session);
				const inFlight = await answeringTransaction(session, questions[0], sam.participant.id, 2);

				let settled = false;
				const closing = closeQuestion(two, session.id, ada).then((res) => {
					settled = true;
					return res;
				});
				await sleep(HOLD_MS);
				expect(settled, "the close waits for the answer holding the session row").toBe(false);
				expect(parsedSession(await read(one, session.id, ada)).questionPhase).toBe("open");
				await inFlight.finish("commit");
				const res = await closing;

				expect(parsedSession(res)).toMatchObject({ currentQuestionId: questions[0].id, questionPhase: "closed" });
				expect((await responsesOf(session.id)).map((row) => row.answer)).toEqual([answer(questions[0], 2).answer]);
				expect((await tallied(ada, session.id, questions[0].id)).responseCount).toBe(1);
				expect(await shown(one, sam.cookie)).toEqual({
					question: studentView(questions[0]),
					phase: "closed",
					answer: answer(questions[0], 2).answer,
					feedback: null,
				});
				expectJsonError(await respond(one, sam.cookie, answer(questions[0], 0)), 409, QUESTION_CLOSED);
			});

			it("refuses with 409 every answer that waited on a close holding the session row, once the close commits, storing none", async () => {
				const ada = await instructor("Ada");
				const { questions, session } = await started(ada);
				const people = [];
				for (let index = 0; index < 6; index++) {
					people.push(await joined(session, `Student ${index}`));
				}
				const closing = await closingTransaction(session.id);

				const sent = people.map((person, index) => respond(index % 2 === 0 ? one : two, person.cookie, answer(questions[0], index % 3)).then((res) => res));
				await sleep(HOLD_MS);
				expect(await responsesOf(session.id), "nothing stored while the close holds the row").toEqual([]);
				await closing.finish("commit");
				const outcomes = await Promise.all(sent);

				for (const res of outcomes) {
					expectJsonError(res, 409, QUESTION_CLOSED);
				}
				expect(await responsesOf(session.id)).toEqual([]);
				expect((await tallied(ada, session.id, questions[0].id)).responseCount).toBe(0);
			});

			it("stores answers that waited on a close which rolled back instead, since the question is still open", async () => {
				const ada = await instructor("Ada");
				const { questions, session } = await started(ada);
				const sam = await joined(session);
				const closing = await closingTransaction(session.id);

				const sending = respond(one, sam.cookie, answer(questions[0], 1)).then((res) => res);
				await sleep(HOLD_MS);
				await closing.finish("rollback");
				const res = await sending;

				expect(res.status, res.text).toBe(200);
				expect((await responsesOf(session.id)).map((row) => row.answer)).toEqual([answer(questions[0], 1).answer]);
				expect(parsedSession(await read(one, session.id, ada)).questionPhase).toBe("open");
			});

			it("in a burst through both replicas, stores exactly the answers that got 200 and none that got 409, and refuses every later one", async () => {
				const ada = await instructor("Ada");
				const { questions, session } = await started(ada);
				const people = [];
				for (let index = 0; index < 10; index++) {
					people.push(await joined(session, `Student ${index}`));
				}

				const sent = people.map((person, index) =>
					respond(index % 2 === 0 ? one : two, person.cookie, answer(questions[0], index % 3)).then((res) => ({ person, index, res })),
				);
				const closing = closeQuestion(one, session.id, ada);
				const [outcomes, closeRes] = await Promise.all([Promise.all(sent), closing]);

				expect(parsedSession(closeRes).questionPhase).toBe("closed");
				const rows = await responsesOf(session.id);
				const storedFor = new Set(rows.map((row) => row.participant_id));
				for (const { person, index, res } of outcomes) {
					if (res.status === 200) {
						expect(storedFor.has(person.participant.id), `student ${index} was told the answer counted`).toBe(true);
					} else {
						expectJsonError(res, 409, QUESTION_CLOSED);
						expect(storedFor.has(person.participant.id), `student ${index} was refused`).toBe(false);
					}
				}
				expect(rows).toHaveLength(outcomes.filter(({ res }) => res.status === 200).length);
				expect((await tallied(ada, session.id, questions[0].id)).responseCount).toBe(rows.length);

				const late = await Promise.all(people.map((person) => respond(two, person.cookie, answer(questions[0], 0))));
				for (const res of late) {
					expectJsonError(res, 409, QUESTION_CLOSED);
				}
				expect(await responsesOf(session.id)).toEqual(rows);
			});
		});
	});

	describe("criterion 8 (phase): GET /api/participants/me/question while the question is closed", () => {
		it("still shows the closed question as the session pinned it, phase closed, the participant's own answer and no feedback", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");
			expect((await respond(one, sam.cookie, answer(questions[0], 1))).status).toBe(200);
			await closed(one, session.id, ada);

			for (const target of [one, two]) {
				const samSees = await currentQuestion(target, sam.cookie);
				expect(samSees.status, samSees.text).toBe(200);
				expect(samSees.body).toEqual({
					question: studentView(questions[0]),
					phase: "closed",
					answer: answer(questions[0], 1).answer,
					feedback: null,
				});
				expect(samSees.text).not.toMatch(/correct/i);
				expect(await shown(target, kim.cookie)).toEqual({ question: studentView(questions[0]), phase: "closed", answer: null, feedback: null });
			}
		});

		it("gives a student who joins after the close the closed question with no answer", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			await closed(one, session.id, ada);

			const late = await joined(session, "Late");

			expect(late.session).toMatchObject({ currentQuestionId: questions[0].id, questionPhase: "closed", answerRevealed: false });
			expect(await shown(two, late.cookie)).toEqual({ question: studentView(questions[0]), phase: "closed", answer: null, feedback: null });
		});

		it("carries the phase in GET /api/participants/me, before and after the close and after a reopen", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			const sam = await joined(session);
			const mine = async () => {
				const res = await me(two, sam.cookie);
				expect(res.status, res.text).toBe(200);
				return participantSessionResponseSchema.strict().parse(res.body).session;
			};
			expect(await mine()).toMatchObject({ currentQuestionId: questions[0].id, questionPhase: "open", answerRevealed: false });

			const closedSession = await closed(one, session.id, ada);
			expect(await mine()).toMatchObject({
				currentQuestionId: questions[0].id,
				questionPhase: "closed",
				answerRevealed: false,
				updatedAt: closedSession.updatedAt,
			});

			parsedSession(await setCurrent(one, session.id, ada, questions[0].id));
			expect(await mine()).toMatchObject({ currentQuestionId: questions[0].id, questionPhase: "open", answerRevealed: false });
		});

		it("shows the pinned version, not an edited head, once the closed question is cleared, edited and reopened after answers", async () => {
			const ada = await instructor("Ada");
			const { collection, questions, session } = await started(ada);
			const sam = await joined(session);
			expect((await respond(one, sam.cookie, answer(questions[0], 0))).status).toBe(200);
			await closed(one, session.id, ada);
			parsedSession(await setCurrent(one, session.id, ada, null));
			const edit = await http(one)
				.put(`/api/collections/${collection.id}/questions/${questions[0].id}`)
				.set("Cookie", ada.cookie)
				.send({ ...mcq(`${questions[0].prompt} (edited)`) });
			expect(edit.status, edit.text).toBe(200);
			parsedSession(await setCurrent(one, session.id, ada, questions[0].id));
			await closed(one, session.id, ada);

			expect(await shown(one, sam.cookie)).toEqual({
				question: studentView(questions[0]),
				phase: "closed",
				answer: answer(questions[0], 0).answer,
				feedback: null,
			});
		});
	});

	describe("F10 lock: a question shown closed is still in use", () => {
		it("refuses edits and deletes of the closed question until it is cleared, replaced or its session ends", async () => {
			const ada = await instructor("Ada");
			const { collection, questions, session } = await started(ada, [mcq("Q1"), mcq("Q2"), mcq("Q3")]);
			const questionUrl = (question: Question) => `/api/collections/${collection.id}/questions/${question.id}`;
			const edit = (question: Question, prompt: string) => http(two).put(questionUrl(question)).set("Cookie", ada.cookie).send(mcq(prompt));
			const remove = (question: Question) => http(two).delete(questionUrl(question)).set("Cookie", ada.cookie).send({});
			const inUse = async (question: Question) => {
				const res = await http(one).get(questionUrl(question)).set("Cookie", ada.cookie);
				expect(res.status, res.text).toBe(200);
				return (res.body as { question: Question }).question.inUse;
			};

			await closed(one, session.id, ada);
			expect(await inUse(questions[0])).toBe(true);
			expectJsonError(await edit(questions[0], "Changed while closed?"), 409, QUESTION_OPEN_NO_EDIT);
			expectJsonError(await remove(questions[0]), 409, QUESTION_OPEN_NO_DELETE);

			parsedSession(await setCurrent(one, session.id, ada, null));
			expect(await inUse(questions[0])).toBe(false);
			expect((await edit(questions[0], "Changed after clearing?")).status).toBe(200);

			parsedSession(await setCurrent(one, session.id, ada, questions[1].id));
			await closed(one, session.id, ada);
			expectJsonError(await edit(questions[1], "Changed while closed?"), 409, QUESTION_OPEN_NO_EDIT);
			parsedSession(await setCurrent(one, session.id, ada, questions[2].id));
			expect(await inUse(questions[1])).toBe(false);
			expect((await edit(questions[1], "Changed after another opened?")).status).toBe(200);

			await closed(one, session.id, ada);
			expectJsonError(await remove(questions[2]), 409, QUESTION_OPEN_NO_DELETE);
			parsedSession(await end(one, session.id, ada));
			expect(await inUse(questions[2])).toBe(false);
			expect((await remove(questions[2])).status).toBe(204);
		});
	});

	describe("criterion 7: every move pushes session:state with the phase, and nothing about the answer", () => {
		it("tells instructors and students on both replicas when the question closes, through Valkey, with exactly the seven keys", async () => {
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

			const pending = everyone.map((socket) => socket.nextState());
			const closedSession = await closed(right, session.id, ada);

			for (const received of await Promise.all(pending)) {
				expectExactState(received, {
					sessionId: session.id,
					status: "live",
					currentQuestionId: questions[0].id,
					questionPhase: "closed",
					answerRevealed: false,
					resultsShown: false,
					updatedAt: closedSession.updatedAt,
					qa: { open: false, slot: false, perMinute: 5 },
				});
			}
		});

		it("pushes each move in order: open, close, reopen, close, open another, close, clear, end", async () => {
			const ada = await signIn(left.app, oidc, "Ada");
			const { questions, session } = await started(ada, undefined, { open: false, through: left });
			const sam = await joined(session, "Sam", left);
			const student = await watching(right, sam.cookie);
			const teacher = await watching(left, ada.cookie);
			expect((await student.studentWatch()).ok).toBe(true);
			expect((await teacher.watch(session.id)).ok).toBe(true);

			const moves: (() => Promise<Response>)[] = [
				() => setCurrent(left, session.id, ada, questions[0].id),
				() => closeQuestion(right, session.id, ada),
				() => setCurrent(left, session.id, ada, questions[0].id),
				() => closeQuestion(left, session.id, ada),
				() => setCurrent(right, session.id, ada, questions[1].id),
				() => closeQuestion(left, session.id, ada),
				() => setCurrent(left, session.id, ada, null),
				() => end(right, session.id, ada),
			];
			for (const move of moves) {
				const pending = [student.nextState(), teacher.nextState()];
				const after = parsedSession(await move());
				for (const received of await Promise.all(pending)) {
					expectExactState(received, stateOf(after));
				}
			}
			expect(student.states.map((state) => [state.currentQuestionId, state.questionPhase, state.answerRevealed])).toEqual([
				[questions[0].id, "open", false],
				[questions[0].id, "closed", false],
				[questions[0].id, "open", false],
				[questions[0].id, "closed", false],
				[questions[1].id, "open", false],
				[questions[1].id, "closed", false],
				[null, null, false],
				[null, null, false],
			]);
		});

		it("pushes nothing for a refused close: another instructor's, a body with other keys, or one already closed", async () => {
			const ada = await signIn(left.app, oidc, "Ada");
			const bob = await signIn(left.app, oidc, "Bob");
			const { session } = await started(ada, undefined, { through: left });
			const sam = await joined(session, "Sam", left);
			const student = await watching(right, sam.cookie);
			const teacher = await watching(left, ada.cookie);
			expect((await student.studentWatch()).ok).toBe(true);
			expect((await teacher.watch(session.id)).ok).toBe(true);

			expect((await closeQuestion(left, session.id, bob)).status).toBe(404);
			expect((await closeQuestion(left, session.id, ada, { questionId: session.currentQuestionId, extra: true })).status).toBe(400);
			const pending = [student.nextState(), teacher.nextState()];
			await closed(left, session.id, ada);
			await Promise.all(pending);
			expect((await closeQuestion(right, session.id, ada)).status).toBe(409);
			await quietPeriod();

			expect(student.states).toHaveLength(1);
			expect(teacher.states).toHaveLength(1);
		});

		it("acks session:watch and student:watch with the closed phase for sockets that connect after the close", async () => {
			const ada = await signIn(left.app, oidc, "Ada");
			const { questions, session } = await started(ada, undefined, { through: left });
			const sam = await joined(session, "Sam", left);
			const closedSession = await closed(left, session.id, ada);
			const expected: SessionState = {
				sessionId: session.id,
				status: "live",
				currentQuestionId: questions[0].id,
				questionPhase: "closed",
				answerRevealed: false,
				resultsShown: false,
				updatedAt: closedSession.updatedAt,
				qa: { open: false, slot: false, perMinute: 5 },
			};

			const teacher = await watching(right, ada.cookie);
			const student = await watching(right, sam.cookie);
			const teacherAck = watchSessionAckSchema.parse(await teacher.watch(session.id));
			const studentAck = watchSessionAckSchema.parse(await student.studentWatch());

			expect(teacherAck.ok).toBe(true);
			expect(studentAck.ok).toBe(true);
			expectExactState((teacherAck as { state: unknown }).state, expected);
			expectExactState((studentAck as { state: unknown }).state, expected);
		});
	});
});
