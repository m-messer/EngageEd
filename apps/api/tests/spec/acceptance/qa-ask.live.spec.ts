import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { asc, count, eq } from "drizzle-orm";
import type { Response } from "supertest";
import type { Redis } from "ioredis";
import { z } from "zod";
import {
	askQaQuestionRequestSchema,
	collectionResponseSchema,
	errorResponseSchema,
	type OwnQaQuestion,
	ownQaQuestionResponseSchema,
	ownQaQuestionSchema,
	ownQaQuestionsResponseSchema,
	participantSessionResponseSchema,
	QA_CLOSED,
	QA_MAX_PER_SESSION,
	QA_QUESTION_MAX_LENGTH,
	QA_QUESTION_NOT_FOUND,
	QA_SESSION_FULL,
	type QaQuestion,
	qaQuestionSchema,
	qaWithdrawnSchema,
	type QuestionEnvelope as Question,
	type Session,
	type SessionQaSettings,
	sessionQaResponseSchema,
	sessionResponseSchema,
	tooManyQaQuestions,
	withdrawQaQuestionRequestSchema,
} from "@engageed/shared";
import { type McqQuestion } from "@engageed/plugin-mcq";
import { participants, sessions } from "@engageed/db";
import { NOT_JOINED } from "../../../src/routes/participants";
import { SESSION_NOT_FOUND } from "../../../src/routes/sessions";
import { driverError } from "../../../src/services/pg-errors";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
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
	decodeToken,
	loadParticipantSeams,
	mintToken,
	PARTICIPANT_COOKIE_NAME,
	type ParticipantSeams,
	participantToken,
	TEST_PARTICIPANT_TOKEN,
} from "../../support/participants";
import { audienceQuestionsTable, loadQaSeams, type QaSeams } from "../../support/qa";
import { createQuestion, mcqInput } from "../../support/questions";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// Acceptance tests for F18 "Q&A", api-ask slice (criteria 2, 4, 5, 6, 7 and 8,
// and the API side of 9), written from the acceptance criteria and
// packages/shared/src/qa.ts before any implementation. A student asks with
// POST /api/participants/me/qa, lists their own questions with GET and
// withdraws one with DELETE; the instructor reads the session's questions
// with GET /api/sessions/:sessionId/qa and is told of each one asked or
// withdrawn through qa:asked and qa:withdrawn in the instructor room.
//
// Q&A slots come in a later slice: here Q&A is open exactly while it is
// switched on and the session is live, and every question's questionId is
// null.
//
// The replicas are wired as tests/support/qa.ts describes: createQaStore
// from src/services/qa.ts, given to the participants router as `qa` with the
// realtime as `events`, and to the sessions router as `qa`. The table is read
// and seeded through the Drizzle declaration in that file.
//
// Two replicas share Postgres and Socket.IO through the Redis adapter, each
// serving instructors' and students' sockets. Skipped when Postgres or
// Valkey does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("Q&A asking acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const NOT_SIGNED_IN = "Not signed in.";
const NOT_A_JSON_OBJECT = "The request body must be a JSON object.";
/** Postgres check_violation and foreign_key_violation. */
const CHECK_VIOLATION = "23514";
const FOREIGN_KEY_VIOLATION = "23503";
/** How long an instructor may wait to be told of a question: "within about a second". */
const ARRIVAL_MS = 1500;
/** The rate limit's window, a minute, as Retry-After counts it. */
const WINDOW_SECONDS = 60;

const strictOwnQuestionResponse = z.object({ question: ownQaQuestionSchema.strict() }).strict();
const strictOwnQuestionsResponse = z.object({ questions: z.array(ownQaQuestionSchema.strict()) }).strict();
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

/** The message the contract's schema gives for a body it refuses. */
function schemaMessage(schema: z.ZodType, body: unknown): string {
	const parsed = schema.safeParse(body);
	if (parsed.success) {
		throw new Error(`the contract takes ${JSON.stringify(body)}`);
	}
	return parsed.error.issues[0].message;
}

/** What an instructor is told of a question a student was told was stored, in this slice. */
const asInstructorSees = (own: OwnQaQuestion): QaQuestion => ({ ...own, questionId: null });

/** Oldest first, then by id, as the instructor's list is ordered. */
function byAskedAtThenId(left: { askedAt: string; id: string }, right: { askedAt: string; id: string }): number {
	const leftTime = Date.parse(left.askedAt);
	const rightTime = Date.parse(right.askedAt);
	if (leftTime !== rightTime) {
		return leftTime - rightTime;
	}
	if (left.id === right.id) {
		return 0;
	}
	return left.id < right.id ? -1 : 1;
}

type Student = { cookie: string; participantId: string; name: string };

/** Every qa:asked and qa:withdrawn a socket received, in order. */
type QaEvents = { asked: unknown[]; withdrawn: unknown[] };

describe.skipIf(!reachable)("Q&A asking acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance-qa-ask:${randomBytes(4).toString("hex")}:`;
	const connections: Redis[] = [];
	const replicas: Replica[] = [];
	const watchers: Watcher[] = [];
	const oidc = createFakeOidc();
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let liveSeams: LiveSessionSeams;
	let participantSeams: ParticipantSeams;
	let qaSeams: QaSeams;
	let redis: Redis;
	let one: Replica;
	let two: Replica;

	/** One API replica with the participant routes, Q&A, students' sockets and the Redis adapter. */
	const replica = async () => {
		const qa = qaSeams.createQaStore(postgres.db);
		const started = await startReplica({
			postgres,
			redisUrl,
			keyPrefix,
			oidc,
			seams: liveSeams,
			connections,
			realtimeRedis: true,
			participants: participantSeams,
			participantsRouterOptions: (realtime) => ({ qa, events: realtime }),
			sessionsRouterOptions: () => ({ qa }),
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
		redis = createRequestRedisConnection(redisUrl, "acceptance-qa-ask-check");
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
		const keys = redis ? await redis.keys(`${keyPrefix}*`) : [];
		if (keys.length > 0) {
			await redis.del(...keys);
		}
		await Promise.all(connections.map((connection) => connection.quit().catch(() => undefined)));
		await postgres?.close();
		await database?.drop();
	});

	// REST calls, each through whichever replica is given.
	const ask = (target: Replica, cookie: string | undefined, body: unknown) => {
		const call = http(target).post("/api/participants/me/qa");
		return (cookie === undefined ? call : call.set("Cookie", cookie)).send(body as object);
	};
	const listOwn = (target: Replica, cookie: string | undefined) => {
		const call = http(target).get("/api/participants/me/qa");
		return cookie === undefined ? call : call.set("Cookie", cookie);
	};
	const withdraw = (target: Replica, cookie: string | undefined, body: unknown) => {
		const call = http(target).delete("/api/participants/me/qa");
		return (cookie === undefined ? call : call.set("Cookie", cookie)).send(body as object);
	};
	const listSession = (target: Replica, sessionId: string, cookie: string | undefined) => {
		const call = http(target).get(`/api/sessions/${sessionId}/qa`);
		return cookie === undefined ? call : call.set("Cookie", cookie);
	};
	const setQa = (target: Replica, sessionId: string, who: SignedInInstructor, body: SessionQaSettings) =>
		http(target).put(`/api/sessions/${sessionId}/qa`).set("Cookie", who.cookie).send(body);
	const setCurrent = (target: Replica, sessionId: string, who: SignedInInstructor, questionId: string | null) =>
		http(target).put(`/api/sessions/${sessionId}/current-question`).set("Cookie", who.cookie).send({ questionId });
	const closeQuestion = (target: Replica, sessionId: string, who: SignedInInstructor, questionId: string) =>
		http(target).post(`/api/sessions/${sessionId}/close-question`).set("Cookie", who.cookie).send({ questionId });
	const end = (target: Replica, sessionId: string, who: SignedInInstructor) =>
		http(target).post(`/api/sessions/${sessionId}/end`).set("Cookie", who.cookie).send({});

	const instructor = (name: string) => signIn(one.app, oidc, name);

	/** A live session of a new collection of `who`'s with two MCQs, nothing on screen, Q&A as `qa` says. */
	async function started(who: SignedInInstructor, qa: SessionQaSettings | "off" = { enabled: true, perMinute: 30 }) {
		const res = await http(one).post("/api/collections").set("Cookie", who.cookie).send({ title: "Week 18" }).expect(201);
		const collection = collectionResponseSchema.parse(res.body).collection;
		const questions: McqQuestion[] = [];
		for (const prompt of ["Which is a vector?", "Which is a scalar?"]) {
			questions.push((await createQuestion(one.app, who, collection.id, mcqInput(prompt, 3))) as Question as McqQuestion);
		}
		const startedRes = await http(one).post(`/api/collections/${collection.id}/sessions`).set("Cookie", who.cookie).send({});
		expect(startedRes.status, startedRes.text).toBe(201);
		const session: Session = sessionResponseSchema.parse(startedRes.body).session;
		if (qa !== "off") {
			const set = await setQa(one, session.id, who, qa);
			expect(set.status, set.text).toBe(200);
		}
		return { collection, questions, session };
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

	/** Asks and expects 201; the question as the student was told it was stored. */
	async function asked(target: Replica, student: Student, text: string): Promise<OwnQaQuestion> {
		const res = await ask(target, student.cookie, { text });
		expect(res.status, res.text).toBe(201);
		return strictOwnQuestionResponse.parse(res.body).question;
	}

	/** The student's own questions, expecting 200. */
	async function own(target: Replica, student: Student): Promise<OwnQaQuestion[]> {
		const res = await listOwn(target, student.cookie);
		expect(res.status, res.text).toBe(200);
		return strictOwnQuestionsResponse.parse(res.body).questions;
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

	async function rowCount(sessionId: string): Promise<number> {
		const [row] = await postgres.db
			.select({ total: count() })
			.from(audienceQuestionsTable)
			.where(eq(audienceQuestionsTable.sessionId, sessionId));
		return row.total;
	}

	/** Inserts rows straight into the table, in batches, all by one participant; their ids, in order. */
	async function seed(sessionId: string, participantId: string, texts: string[], createdAt?: Date): Promise<string[]> {
		const ids: string[] = [];
		const batchSize = 250;
		for (let start = 0; start < texts.length; start += batchSize) {
			const batch = texts.slice(start, start + batchSize).map((text) => ({
				sessionId,
				participantId,
				text,
				...(createdAt === undefined ? {} : { createdAt }),
			}));
			const inserted = await postgres.db.insert(audienceQuestionsTable).values(batch).returning({ id: audienceQuestionsTable.id });
			ids.push(...inserted.map((row) => row.id));
		}
		return ids;
	}

	async function watching(target: Replica, cookie: string) {
		const socket = await watcher(target.url, { cookie });
		watchers.push(socket);
		return socket;
	}

	/** Starts recording the Q&A events a socket receives. */
	function recordQa(socket: Watcher): QaEvents {
		const received: QaEvents = { asked: [], withdrawn: [] };
		socket.socket.on("qa:asked" as never, ((payload: unknown) => received.asked.push(payload)) as never);
		socket.socket.on("qa:withdrawn" as never, ((payload: unknown) => received.withdrawn.push(payload)) as never);
		return received;
	}

	/** An instructor socket on `target` watching `sessionId`, recording Q&A events. */
	async function instructorWatching(target: Replica, who: SignedInInstructor, sessionId: string) {
		const socket = await watching(target, who.cookie);
		expect((await socket.watch(sessionId)).ok).toBe(true);
		return recordQa(socket);
	}

	/** A student socket on `target` after student:watch, recording Q&A events. */
	async function studentWatching(target: Replica, student: Student) {
		const socket = await watching(target, student.cookie);
		expect((await socket.studentWatch()).ok).toBe(true);
		return recordQa(socket);
	}

	describe("criterion 2: a student asks while Q&A is on", () => {
		it("answers 201 { question } with the text trimmed, and stores it against the student and the session", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Samira Quill");
			const before = Date.now();

			const res = await ask(two, sam.cookie, { text: "   Why is the sky   blue?  " });

			expect(res.status, res.text).toBe(201);
			expect(ownQaQuestionResponseSchema.safeParse(res.body).success, res.text).toBe(true);
			const question = strictOwnQuestionResponse.parse(res.body).question;
			expect(question.text).toBe("Why is the sky   blue?");
			expect(Date.parse(question.askedAt)).toBeGreaterThanOrEqual(before - 1000);
			expect(Date.parse(question.askedAt)).toBeLessThanOrEqual(Date.now() + 1000);
			expect(res.headers["cache-control"]).toBe("no-store");

			const rows = await rowsOf(session.id);
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				id: question.id,
				sessionId: session.id,
				participantId: sam.participantId,
				questionId: null,
				text: "Why is the sky   blue?",
			});
			expect(rows[0].createdAt.toISOString()).toBe(question.askedAt);
		});

		it("takes a question with a question on screen, open or closed, and with none", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			const sam = await joined(session, "Sam");

			expect((await setCurrent(one, session.id, ada, questions[0].id)).status).toBe(200);
			const whileOpen = await asked(two, sam, "Asked while a question is open");
			expect((await closeQuestion(one, session.id, ada, questions[0].id)).status).toBe(200);
			const whileClosed = await asked(one, sam, "Asked while it is closed");
			expect((await setCurrent(two, session.id, ada, null)).status).toBe(200);
			const betweenQuestions = await asked(two, sam, "Asked with nothing on screen");

			expect(await own(one, sam)).toEqual([whileOpen, whileClosed, betweenQuestions]);
			expect((await rowsOf(session.id)).map((row) => row.questionId)).toEqual([null, null, null]);
		});

		it("stores the same question asked twice as two questions", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");

			const first = await asked(one, sam, "What is a vector?");
			const second = await asked(two, sam, "What is a vector?");

			expect(second.id).not.toBe(first.id);
			expect(await own(one, sam)).toEqual([first, second]);
			expect(await rowCount(session.id)).toBe(2);
		});

		it("takes a question of exactly 200 characters, counting characters rather than bytes, once trimmed", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			const longest = "é".repeat(QA_QUESTION_MAX_LENGTH);

			expect((await asked(one, sam, longest)).text).toBe(longest);
			expect((await asked(one, sam, `  ${"a".repeat(QA_QUESTION_MAX_LENGTH)}  `)).text).toBe("a".repeat(QA_QUESTION_MAX_LENGTH));
			expect((await asked(one, sam, "?")).text).toBe("?");
		});
	});

	describe("criterion 2: asking while Q&A is closed", () => {
		it("answers 409 QA_CLOSED while Q&A is off, from the start and once switched off, and stores nothing", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada, "off");
			const sam = await joined(session, "Sam");

			expectJsonError(await ask(one, sam.cookie, { text: "Is this on?" }), 409, QA_CLOSED);
			expect((await setCurrent(one, session.id, ada, questions[0].id)).status).toBe(200);
			expectJsonError(await ask(two, sam.cookie, { text: "Is this on now?" }), 409, QA_CLOSED);

			expect((await setQa(two, session.id, ada, { enabled: true, perMinute: 30 })).status).toBe(200);
			await asked(one, sam, "Now it is on");
			expect((await setQa(one, session.id, ada, { enabled: false, perMinute: 30 })).status).toBe(200);
			expectJsonError(await ask(two, sam.cookie, { text: "And off again?" }), 409, QA_CLOSED);

			expect((await rowsOf(session.id)).map((row) => row.text)).toEqual(["Now it is on"]);
		});

		it("answers 409 QA_CLOSED once the session has ended, though Q&A was on, and stores nothing", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			await asked(one, sam, "Before the end");
			expect((await end(one, session.id, ada)).status).toBe(200);

			expectJsonError(await ask(two, sam.cookie, { text: "After the end" }), 409, QA_CLOSED);
			expectJsonError(await ask(one, sam.cookie, { text: "After the end" }), 409, QA_CLOSED);

			expect((await rowsOf(session.id)).map((row) => row.text)).toEqual(["Before the end"]);
		});
	});

	describe("criterion 5: a question that breaks the text rules", () => {
		it("answers 400 with the schema's message, and stores nothing", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");

			const bodies: unknown[] = [
				{},
				{ text: "" },
				{ text: "    " },
				{ text: "a".repeat(QA_QUESTION_MAX_LENGTH + 1) },
				{ text: "é".repeat(QA_QUESTION_MAX_LENGTH + 1) },
				{ text: "Two\nlines" },
				{ text: "Carriage\rreturn" },
				{ text: "A\ttab" },
				{ text: "A bell\u0007" },
				{ text: "Right-to-left ‮override" },
				{ text: "An isolate ⁦here" },
				{ text: "​" },
				{ text: "​‌‍" },
				{ text: 42 },
				{ text: null },
				{ text: ["Why?"] },
				{ text: "Why?", questionId: randomUUID() },
				{ text: "Why?", participantId: sam.participantId },
			];
			for (const body of bodies) {
				expectJsonError(await ask(two, sam.cookie, body), 400, schemaMessage(askQaQuestionRequestSchema, body));
			}

			expect(await rowCount(session.id)).toBe(0);
			expect(await own(one, sam)).toEqual([]);
		});

		it("gives the one length message for an empty or over-long question", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");

			expectJsonError(await ask(one, sam.cookie, { text: "" }), 400, "You must enter your question.");
			expectJsonError(
				await ask(one, sam.cookie, { text: "a".repeat(QA_QUESTION_MAX_LENGTH + 1) }),
				400,
				`Your question must be at most ${QA_QUESTION_MAX_LENGTH} characters long.`,
			);
		});

		it("answers 400 to JSON that is not an object, and 415 to a body sent as text", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			const url = "/api/participants/me/qa";

			const sendRaw = (rawBody: string) =>
				http(one).post(url).set("Cookie", sam.cookie).set("Content-Type", "application/json").send(rawBody);
			for (const rawBody of ["[]", '[{"text":"Why?"}]']) {
				expectJsonError(await sendRaw(rawBody), 400, NOT_A_JSON_OBJECT);
			}
			expectJsonError(await sendRaw('{"text":'), 400);
			const asText = await http(one)
				.post(url)
				.set("Cookie", sam.cookie)
				.set("Content-Type", "text/plain")
				.send(JSON.stringify({ text: "Why?" }));
			expectJsonError(asText, 415);

			expect(await rowCount(session.id)).toBe(0);
		});
	});

	describe("criterion 9: the text is plain text, stored and returned byte for byte", () => {
		it("keeps markup, maths and Markdown exactly as typed in every answer and push", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			const teacher = await instructorWatching(one, ada, session.id);
			const texts = ["<img src=x onerror=alert(1)>", "$x$", "**bold** and `code`", "&lt;b&gt; & \\frac{1}{2}"];

			const stored: OwnQaQuestion[] = [];
			for (const text of texts) {
				const question = await asked(two, sam, text);
				expect(question.text).toBe(text);
				stored.push(question);
			}

			expect((await own(one, sam)).map((question) => question.text)).toEqual(texts);
			expect((await sessionList(two, session.id, ada)).map((question) => question.text)).toEqual(texts);
			expect((await rowsOf(session.id)).map((row) => row.text)).toEqual(texts);
			await expect.poll(() => teacher.asked.length, { timeout: ARRIVAL_MS }).toBe(texts.length);
			expect(teacher.asked.map((payload) => (payload as QaQuestion).text)).toEqual(texts);
		});
	});

	describe("criterion 4: the session's per-minute limit", () => {
		it("answers 429 with tooManyQaQuestions and Retry-After past the limit, counted across replicas, storing nothing", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada, { enabled: true, perMinute: 2 });
			const sam = await joined(session, "Sam");

			await asked(one, sam, "First");
			await asked(two, sam, "Second");
			const refused = await ask(one, sam.cookie, { text: "Third" });

			expectJsonError(refused, 429, tooManyQaQuestions(2));
			const retryAfter = Number(refused.headers["retry-after"]);
			expect(Number.isInteger(retryAfter), String(refused.headers["retry-after"])).toBe(true);
			expect(retryAfter).toBeGreaterThanOrEqual(1);
			expect(retryAfter).toBeLessThanOrEqual(WINDOW_SECONDS);
			expectJsonError(await ask(two, sam.cookie, { text: "Fourth" }), 429, tooManyQaQuestions(2));

			expect((await own(two, sam)).map((question) => question.text)).toEqual(["First", "Second"]);
			expect(await rowCount(session.id)).toBe(2);
		});

		it("counts per student: another student asks freely while one is held back", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada, { enabled: true, perMinute: 1 });
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim", two);

			await asked(one, sam, "Sam's one question");
			expectJsonError(await ask(two, sam.cookie, { text: "Sam again" }), 429, tooManyQaQuestions(1));

			await asked(two, kim, "Kim's one question");
			expectJsonError(await ask(one, kim.cookie, { text: "Kim again" }), 429, tooManyQaQuestions(1));
			expect(await rowCount(session.id)).toBe(2);
		});

		it("holds a raised limit from the next question", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada, { enabled: true, perMinute: 2 });
			const sam = await joined(session, "Sam");
			await asked(one, sam, "One");
			await asked(one, sam, "Two");
			expectJsonError(await ask(one, sam.cookie, { text: "Three" }), 429, tooManyQaQuestions(2));

			expect((await setQa(two, session.id, ada, { enabled: true, perMinute: 4 })).status).toBe(200);

			await asked(two, sam, "Three");
			await asked(one, sam, "Four");
			expectJsonError(await ask(two, sam.cookie, { text: "Five" }), 429, tooManyQaQuestions(4));
			expect((await own(one, sam)).map((question) => question.text)).toEqual(["One", "Two", "Three", "Four"]);
		});

		it("holds a lowered limit from the next question, with the new limit in the sentence", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada, { enabled: true, perMinute: 5 });
			const sam = await joined(session, "Sam");
			await asked(one, sam, "One");
			await asked(one, sam, "Two");

			expect((await setQa(two, session.id, ada, { enabled: true, perMinute: 1 })).status).toBe(200);

			expectJsonError(await ask(two, sam.cookie, { text: "Three" }), 429, tooManyQaQuestions(1));
			expect(await rowCount(session.id)).toBe(2);
		});
	});

	describe("criterion 5: a session holds at most QA_MAX_PER_SESSION questions", () => {
		it("answers 409 QA_SESSION_FULL once full, storing nothing, and counts only questions not withdrawn", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");
			const seeded = await seed(
				session.id,
				sam.participantId,
				Array.from({ length: QA_MAX_PER_SESSION - 1 }, (_, index) => `Seeded question ${index}`),
			);
			const last = await asked(one, kim, "The last question that fits");

			expectJsonError(await ask(two, kim.cookie, { text: "One too many" }), 409, QA_SESSION_FULL);
			expectJsonError(await ask(one, sam.cookie, { text: "One too many" }), 409, QA_SESSION_FULL);
			expect(await rowCount(session.id)).toBe(QA_MAX_PER_SESSION);

			expect((await withdraw(two, sam.cookie, { id: seeded[0] })).status).toBe(204);
			const room = await asked(one, kim, "Room for one more");
			expectJsonError(await ask(two, sam.cookie, { text: "And another" }), 409, QA_SESSION_FULL);

			expect(await rowCount(session.id)).toBe(QA_MAX_PER_SESSION);
			expect(await own(two, kim)).toEqual([last, room]);
		});

		it("counts each session apart: another session's students still ask", async () => {
			const ada = await instructor("Ada");
			const full = await started(ada);
			const other = await started(ada);
			const sam = await joined(full.session, "Sam");
			const kim = await joined(other.session, "Kim");
			await seed(
				full.session.id,
				sam.participantId,
				Array.from({ length: QA_MAX_PER_SESSION }, (_, index) => `Seeded question ${index}`),
			);

			expectJsonError(await ask(one, sam.cookie, { text: "Full here" }), 409, QA_SESSION_FULL);
			expect((await asked(two, kim, "Not full here")).text).toBe("Not full here");
		});
	});

	describe("criterion 6: GET /api/participants/me/qa", () => {
		it("lists the student's own questions, oldest first, on any replica, and never another student's", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim", two);

			const first = await asked(one, sam, "Sam first");
			const kimsOne = await asked(two, kim, "Kim's");
			const second = await asked(two, sam, "Sam second");

			const res = await listOwn(two, sam.cookie);
			expect(res.status, res.text).toBe(200);
			expect(ownQaQuestionsResponseSchema.safeParse(res.body).success, res.text).toBe(true);
			expect(res.headers["cache-control"]).toBe("no-store");
			expect(strictOwnQuestionsResponse.parse(res.body).questions).toEqual([first, second]);
			expect(res.text.includes(kimsOne.id)).toBe(false);
			expect(await own(one, kim)).toEqual([kimsOne]);
		});

		it("lists an empty list for a student who has asked nothing, with Q&A off too", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada, "off");
			const sam = await joined(session, "Sam");

			expect(await own(one, sam)).toEqual([]);
		});

		it("still lists them once the session has ended", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			const first = await asked(one, sam, "Before the end");
			const second = await asked(two, sam, "Just before the end");
			expect((await end(one, session.id, ada)).status).toBe(200);

			expect(await own(two, sam)).toEqual([first, second]);
		});
	});

	describe("criterion 6: DELETE /api/participants/me/qa", () => {
		it("withdraws a question, 204 with no body, and it leaves both lists and the table", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			const kept = await asked(one, sam, "Keep this one");
			const gone = await asked(one, sam, "Withdraw this one");

			const res = await withdraw(two, sam.cookie, { id: gone.id });

			expect(res.status, res.text).toBe(204);
			expect(res.text).toBe("");
			expect(await own(one, sam)).toEqual([kept]);
			expect(await sessionList(two, session.id, ada)).toEqual([asInstructorSees(kept)]);
			expect((await rowsOf(session.id)).map((row) => row.id)).toEqual([kept.id]);
		});

		it("withdraws with Q&A switched off too", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			const question = await asked(one, sam, "Asked while on");
			expect((await setQa(one, session.id, ada, { enabled: false, perMinute: 30 })).status).toBe(200);

			expect((await withdraw(two, sam.cookie, { id: question.id })).status).toBe(204);
			expect(await own(one, sam)).toEqual([]);
		});

		it("answers 409 QA_CLOSED once the session has ended, and keeps the question", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			const question = await asked(one, sam, "Asked before the end");
			expect((await end(one, session.id, ada)).status).toBe(200);

			expectJsonError(await withdraw(two, sam.cookie, { id: question.id }), 409, QA_CLOSED);

			expect(await own(one, sam)).toEqual([question]);
			expect(await sessionList(one, session.id, ada)).toEqual([asInstructorSees(question)]);
		});

		it("answers 404 QA_QUESTION_NOT_FOUND, the same each time, for another student's question, a withdrawn one or none", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");
			const kims = await asked(one, kim, "Kim's question");
			const sams = await asked(one, sam, "Sam's question");
			expect((await withdraw(one, sam.cookie, { id: sams.id })).status).toBe(204);

			const unknown = await withdraw(two, sam.cookie, { id: randomUUID() });
			expectJsonError(unknown, 404, QA_QUESTION_NOT_FOUND);
			for (const id of [kims.id, sams.id]) {
				const res = await withdraw(two, sam.cookie, { id });
				expectJsonError(res, 404, QA_QUESTION_NOT_FOUND);
				expect(snapshot(res), id).toEqual(snapshot(unknown));
			}

			expect(await own(one, kim)).toEqual([kims]);
			expect((await rowsOf(session.id)).map((row) => row.id)).toEqual([kims.id]);
		});

		it("answers 400 with the schema's message to a malformed body", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			const question = await asked(one, sam, "Still here");

			const bodies: unknown[] = [{}, { id: "abc" }, { id: 5 }, { id: null }, { id: [question.id] }, { id: question.id, text: "x" }];
			for (const body of bodies) {
				expectJsonError(await withdraw(two, sam.cookie, body), 400, schemaMessage(withdrawQaQuestionRequestSchema, body));
			}

			expect(await own(one, sam)).toEqual([question]);
		});
	});

	describe("criterion 7: GET /api/sessions/:sessionId/qa", () => {
		it("gives the owner every question not withdrawn, oldest first, then by id, with questionId null", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");
			// Four rows asked at the same instant, so only their ids order them.
			const sameInstant = new Date(Date.now() - 60_000);
			await seed(session.id, sam.participantId, ["Tie one", "Tie two"], sameInstant);
			await seed(session.id, kim.participantId, ["Tie three", "Tie four"], sameInstant);
			const samsLive = await asked(one, sam, "Asked live by Sam");
			const kimsLive = await asked(two, kim, "Asked live by Kim");
			const withdrawn = await asked(one, kim, "Withdrawn by Kim");
			expect((await withdraw(one, kim.cookie, { id: withdrawn.id })).status).toBe(204);

			const res = await listSession(two, session.id, ada.cookie);

			expect(res.status, res.text).toBe(200);
			expect(sessionQaResponseSchema.safeParse(res.body).success, res.text).toBe(true);
			expect(res.headers["cache-control"]).toBe("no-store");
			const listed = strictSessionQaResponse.parse(res.body).questions;
			expect(listed).toHaveLength(6);
			expect(listed).toEqual([...listed].sort(byAskedAtThenId));
			expect(listed.slice(0, 4).map((question) => question.text).sort()).toEqual(["Tie four", "Tie one", "Tie three", "Tie two"]);
			expect(listed.slice(0, 4).every((question) => question.askedAt === sameInstant.toISOString())).toBe(true);
			expect(listed.slice(4)).toEqual([asInstructorSees(samsLive), asInstructorSees(kimsLive)]);
			expect(listed.every((question) => question.questionId === null)).toBe(true);
			expect(listed.some((question) => question.id === withdrawn.id)).toBe(false);
		});

		it("gives an empty list for a session nobody has asked in, live or ended", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada, "off");

			expect(await sessionList(one, session.id, ada)).toEqual([]);
			expect((await end(one, session.id, ada)).status).toBe(200);
			expect(await sessionList(two, session.id, ada)).toEqual([]);
		});

		it("still lists the questions once the session has ended", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			const first = await asked(one, sam, "First");
			const second = await asked(two, sam, "Second");
			expect((await end(two, session.id, ada)).status).toBe(200);

			expect(await sessionList(one, session.id, ada)).toEqual([asInstructorSees(first), asInstructorSees(second)]);
		});

		it("never names who asked: no participant id or display name anywhere in the body", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Zebediah Quintrell");
			const kim = await joined(session, "Philippa Vandersnoot");
			await asked(one, sam, "What is a tensor?");
			await asked(two, kim, "What is a scalar?");

			const res = await listSession(one, session.id, ada.cookie);

			expect(res.status, res.text).toBe(200);
			for (const secret of [sam.participantId, kim.participantId, sam.name, kim.name, "Zebediah", "Vandersnoot"]) {
				expect(res.text.includes(secret), secret).toBe(false);
			}
			for (const question of strictSessionQaResponse.parse(res.body).questions) {
				expect(Object.keys(question).sort()).toEqual(["askedAt", "id", "questionId", "text"]);
			}
		});

		it("gives instructor B the missing-session 404 for A's live and ended sessions, identical to an unknown or malformed id, and A's questions are unchanged", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const live = await started(ada);
			const finished = await started(ada);
			const sam = await joined(live.session, "Sam");
			const kim = await joined(finished.session, "Kim");
			const livesQuestion = await asked(one, sam, "Live question");
			const finishedQuestion = await asked(one, kim, "Finished question");
			expect((await end(one, finished.session.id, ada)).status).toBe(200);
			const liveRows = await rowsOf(live.session.id);
			const finishedRows = await rowsOf(finished.session.id);

			const unknown = await listSession(two, randomUUID(), bob.cookie);
			expectJsonError(unknown, 404, SESSION_NOT_FOUND);
			for (const sessionId of [live.session.id, finished.session.id, "abc", "not-a-uuid-at-all"]) {
				const res = await listSession(two, sessionId, bob.cookie);
				expectJsonError(res, 404, SESSION_NOT_FOUND);
				expect(snapshot(res), sessionId).toEqual(snapshot(unknown));
			}

			expect(await rowsOf(live.session.id)).toEqual(liveRows);
			expect(await rowsOf(finished.session.id)).toEqual(finishedRows);
			expect(await sessionList(one, live.session.id, ada)).toEqual([asInstructorSees(livesQuestion)]);
			expect(await sessionList(one, finished.session.id, ada)).toEqual([asInstructorSees(finishedQuestion)]);
		});

		it("answers 401 'Not signed in.' signed out and to a participant's cookie alone", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			await asked(one, sam, "Who can read this?");

			expectJsonError(await listSession(one, session.id, undefined), 401, NOT_SIGNED_IN);
			expectJsonError(await listSession(two, session.id, sam.cookie), 401, NOT_SIGNED_IN);
		});
	});

	describe("criterion 7: qa:asked and qa:withdrawn reach the session's instructors only", () => {
		it("tells instructors watching on both replicas of each question asked and withdrawn", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			const teacherOne = await instructorWatching(one, ada, session.id);
			const teacherTwo = await instructorWatching(two, ada, session.id);

			const question = await asked(two, sam, "Does this reach the instructor?");

			for (const teacher of [teacherOne, teacherTwo]) {
				await expect.poll(() => teacher.asked.length, { timeout: ARRIVAL_MS }).toBe(1);
				expect(qaQuestionSchema.strict().parse(teacher.asked[0])).toEqual(asInstructorSees(question));
			}
			expect(await sessionList(one, session.id, ada)).toEqual([teacherOne.asked[0]]);

			expect((await withdraw(one, sam.cookie, { id: question.id })).status).toBe(204);

			for (const teacher of [teacherOne, teacherTwo]) {
				await expect.poll(() => teacher.withdrawn.length, { timeout: ARRIVAL_MS }).toBe(1);
				expect(qaWithdrawnSchema.strict().parse(teacher.withdrawn[0])).toEqual({ id: question.id });
			}
		});

		it("never tells a student socket, another session's instructor, or an instructor not watching", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { session } = await started(ada);
			const elsewhere = await started(bob);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim", two);
			const teacher = await instructorWatching(one, ada, session.id);
			const studentOne = await studentWatching(one, sam);
			const studentTwo = await studentWatching(two, kim);
			const otherInstructor = await instructorWatching(two, bob, elsewhere.session.id);
			const adaElsewhere = await instructorWatching(one, ada, (await started(ada)).session.id);
			const notWatching = recordQa(await watching(two, ada.cookie));

			const question = await asked(two, sam, "For the instructor only");
			expect((await withdraw(one, sam.cookie, { id: question.id })).status).toBe(204);
			await expect.poll(() => teacher.withdrawn.length, { timeout: ARRIVAL_MS }).toBe(1);
			await quietPeriod();

			expect(teacher.asked).toHaveLength(1);
			for (const others of [studentOne, studentTwo, otherInstructor, adaElsewhere, notWatching]) {
				expect(others).toEqual({ asked: [], withdrawn: [] });
			}
		});

		it("pushes nothing for a refused ask or withdrawal", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada, { enabled: true, perMinute: 1 });
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");
			const teacher = await instructorWatching(two, ada, session.id);
			const kims = await asked(one, kim, "Kim's question");
			await expect.poll(() => teacher.asked.length, { timeout: ARRIVAL_MS }).toBe(1);

			expect((await ask(one, sam.cookie, { text: "" })).status).toBe(400);
			expect((await ask(one, kim.cookie, { text: "Too soon" })).status).toBe(429);
			expect((await withdraw(one, sam.cookie, { id: kims.id })).status).toBe(404);
			expect((await withdraw(one, sam.cookie, { id: "abc" })).status).toBe(400);
			expect((await setQa(one, session.id, ada, { enabled: false, perMinute: 1 })).status).toBe(200);
			expect((await ask(one, sam.cookie, { text: "While closed" })).status).toBe(409);
			await quietPeriod();

			expect(teacher).toEqual({ asked: [teacher.asked[0]], withdrawn: [] });
		});
	});

	describe("criterion 8: the student routes take only the participant token of their own session", () => {
		it("answers 401 with no cookie and with an instructor's cookie alone, storing and withdrawing nothing", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			const question = await asked(one, sam, "Mine");

			for (const cookie of [undefined, ada.cookie]) {
				expectJsonError(await ask(two, cookie, { text: "Who am I?" }), 401, NOT_JOINED);
				expectJsonError(await listOwn(two, cookie), 401, NOT_JOINED);
				expectJsonError(await withdraw(two, cookie, { id: question.id }), 401, NOT_JOINED);
			}

			expect((await rowsOf(session.id)).map((row) => row.id)).toEqual([question.id]);
		});

		it("answers 401 to a token that names a participant of one session with another session", async () => {
			const ada = await instructor("Ada");
			const first = await started(ada);
			const second = await started(ada);
			const sam = await joined(first.session, "Sam");
			const kim = await joined(second.session, "Kim");
			const kims = await asked(one, kim, "Kim's question in the second session");
			const claims = decodeToken(sam.cookie.slice(PARTICIPANT_COOKIE_NAME.length + 1));
			const forged = `${PARTICIPANT_COOKIE_NAME}=${mintToken({ ...claims, s: second.session.id }, TEST_PARTICIPANT_TOKEN.secret)}`;

			expectJsonError(await ask(one, forged, { text: "Into the second session" }), 401, NOT_JOINED);
			expectJsonError(await listOwn(one, forged), 401, NOT_JOINED);
			expectJsonError(await withdraw(one, forged, { id: kims.id }), 401, NOT_JOINED);

			expect((await rowsOf(second.session.id)).map((row) => row.id)).toEqual([kims.id]);
			expect(await rowCount(first.session.id)).toBe(0);
		});

		it("never lets a student of one session read or withdraw another session's questions", async () => {
			const ada = await instructor("Ada");
			const first = await started(ada);
			const second = await started(ada);
			const sam = await joined(first.session, "Sam");
			const kim = await joined(second.session, "Kim");
			const sams = await asked(one, sam, "Sam's, in the first session");
			const kims = await asked(two, kim, "Kim's, in the second session");

			expect(await own(one, sam)).toEqual([sams]);
			expectJsonError(await withdraw(two, sam.cookie, { id: kims.id }), 404, QA_QUESTION_NOT_FOUND);

			expect(await own(one, kim)).toEqual([kims]);
			expect(await sessionList(one, second.session.id, ada)).toEqual([asInstructorSees(kims)]);
			expect(await sessionList(one, first.session.id, ada)).toEqual([asInstructorSees(sams)]);
		});
	});

	describe("storage: audience_questions", () => {
		/** Runs `statement` and returns the Postgres error code it fails with, or undefined if it succeeds. */
		async function failureCode(statement: () => PromiseLike<unknown>): Promise<string | undefined> {
			try {
				await statement();
				return undefined;
			} catch (error) {
				return (driverError(error) as { code?: string }).code;
			}
		}

		const insertRow = (values: { sessionId: string; participantId: string; text: string; questionId?: string | null }) =>
			postgres.db.insert(audienceQuestionsTable).values(values);

		it("keeps the text from 1 to 200 characters, counting characters, with questionId optional", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			const row = { sessionId: session.id, participantId: sam.participantId };

			expect(await failureCode(() => insertRow({ ...row, text: "" }))).toBe(CHECK_VIOLATION);
			expect(await failureCode(() => insertRow({ ...row, text: "a".repeat(QA_QUESTION_MAX_LENGTH + 1) }))).toBe(CHECK_VIOLATION);
			expect(await failureCode(() => insertRow({ ...row, text: "a" }))).toBeUndefined();
			expect(await failureCode(() => insertRow({ ...row, text: "é".repeat(QA_QUESTION_MAX_LENGTH) }))).toBeUndefined();
			expect(await failureCode(() => insertRow({ ...row, text: "No slot", questionId: null }))).toBeUndefined();

			const rows = await rowsOf(session.id);
			expect(rows.map((stored) => stored.text)).toEqual(["a", "é".repeat(QA_QUESTION_MAX_LENGTH), "No slot"]);
			expect(rows.every((stored) => stored.questionId === null)).toBe(true);
		});

		it("refuses a row whose participant is of another session", async () => {
			const ada = await instructor("Ada");
			const first = await started(ada);
			const second = await started(ada);
			const kim = await joined(second.session, "Kim");

			expect(await failureCode(() => insertRow({ sessionId: first.session.id, participantId: kim.participantId, text: "Wrong session" }))).toBe(
				FOREIGN_KEY_VIOLATION,
			);
			expect(await failureCode(() => insertRow({ sessionId: first.session.id, participantId: randomUUID(), text: "Nobody" }))).toBe(
				FOREIGN_KEY_VIOLATION,
			);
			expect(await rowCount(first.session.id)).toBe(0);
		});

		it("deletes a participant's rows with the participant, and leaves the others", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");
			await seed(session.id, sam.participantId, ["Sam one", "Sam two"]);
			await seed(session.id, kim.participantId, ["Kim one"]);

			await postgres.db.delete(participants).where(eq(participants.id, sam.participantId));

			expect((await rowsOf(session.id)).map((row) => row.text)).toEqual(["Kim one"]);
		});

		it("deletes a session's rows with the session", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			await seed(session.id, sam.participantId, ["One", "Two"]);
			expect((await end(one, session.id, ada)).status).toBe(200);

			await postgres.db.delete(sessions).where(eq(sessions.id, session.id));

			expect(await rowCount(session.id)).toBe(0);
		});
	});
});
