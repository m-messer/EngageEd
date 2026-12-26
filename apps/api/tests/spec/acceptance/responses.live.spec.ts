import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Response } from "supertest";
import type { Redis } from "ioredis";
import { asc, eq } from "drizzle-orm";
import { participants, responses as responsesTable } from "@engageed/db";
import { collectionResponseSchema, errorResponseSchema, participantSessionResponseSchema, type QuestionEnvelope as Question, QUESTION_CLOSED, questionResultsResponseSchema, RESULTS_KEY_TTL_SECONDS, resultsJobSchema, resultsSeqKey, sessionSchema, type Session, submitResponseResponseSchema, TOO_MANY_RESPONSES } from "@engageed/shared";
import { type McqQuestion } from "@engageed/plugin-mcq";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createRedisRateLimiter, type RateLimiter } from "../../../src/services/rate-limit";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { DependencyUnavailableError } from "../../../src/services/errors";
import { createFakeOidc } from "../../support/auth";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { http, loadLiveSessionSeams, type LiveSessionSeams, type Replica, startReplica } from "../../support/live-sessions";
import {
	clearedCookie,
	loadParticipantSeams,
	mintToken,
	PARTICIPANT_COOKIE_NAME,
	type ParticipantSeams,
	participantToken,
	TEST_PARTICIPANT_TOKEN,
} from "../../support/participants";
import { createQuestion, mcqInput } from "../../support/questions";
import {
	createRecordingJobQueue,
	loadResponseSeams,
	responseSeamProblems,
	type ResponseSeams,
	type ResultsQueue,
	TEST_RESPONSE_LIMITS,
} from "../../support/responses";
import {
	closedPort,
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// Acceptance tests for F8 "responses" (API, criteria 1-7, and 10 for
// `GET results`), written from the acceptance criteria, the shared contract
// (packages/shared/src/participants.ts, sessions.ts, questions/*,
// results-queue.ts) and ADR-009 before any implementation. Two API replicas
// share a throwaway Postgres database and Valkey, as two API containers
// would. The results queue is the real producer (createResultsQueue) on real
// Valkey; only the BullMQ queue it adds jobs to is a recording stand-in, so
// the jobs can be read back. Skipped when Postgres or Valkey does not answer,
// unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("responses acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const NOT_SIGNED_IN = "Not signed in.";
const BATCH_MS = 150;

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

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** An MCQ request body with `count` options (the first correct), and `allowMultiple` when given. */
function mcq(prompt: string, count = 3, allowMultiple?: boolean) {
	const body = mcqInput(prompt, count);
	return allowMultiple === undefined ? body : { ...body, content: { ...body.content, allowMultiple } };
}

describe.skipIf(!reachable)("responses acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance:${randomBytes(4).toString("hex")}:`;
	const connections: Redis[] = [];
	const replicas: Replica[] = [];
	const sessionIds: string[] = [];
	const oidc = createFakeOidc();
	const jobs = createRecordingJobQueue();
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let liveSeams: LiveSessionSeams;
	let participantSeams: ParticipantSeams;
	let seams: ResponseSeams;
	let redis: Redis;
	let one: Replica;
	let two: Replica;

	type ReplicaOptions = {
		responseMaxPerParticipant?: number;
		limiter?: RateLimiter;
		resultsQueue?: ResultsQueue;
		limiterPrefix?: string;
	};

	/** One API replica as src/index.ts will build it, with the F8 options on both routers. */
	const replica = async (options: ReplicaOptions = {}) => {
		const connection = createRequestRedisConnection(redisUrl, "acceptance-responses");
		connections.push(connection);
		const responses = seams.createResponseStore(postgres.db);
		const resultsQueue = options.resultsQueue ?? seams.createResultsQueue(connection, jobs, { batchMs: BATCH_MS });
		const router = participantSeams.createParticipantsRouter({
			participants: participantSeams.createParticipantStore(postgres.db),
			limiter: options.limiter ?? createRedisRateLimiter(connection),
			limits: {
				joinMaxPerIp: 1000,
				joinWindowSeconds: 300,
				...TEST_RESPONSE_LIMITS,
				...(options.responseMaxPerParticipant ? { responseMaxPerParticipant: options.responseMaxPerParticipant } : {}),
			},
			participantToken: TEST_PARTICIPANT_TOKEN,
			cookie: { secure: false },
			keyPrefix: options.limiterPrefix ?? keyPrefix,
			responses,
			resultsQueue,
		});
		const started = await startReplica({
			postgres,
			redisUrl,
			keyPrefix,
			oidc,
			seams: liveSeams,
			connections,
			routers: [{ path: "/api/participants", router }],
			results: { responses, resultsQueue },
		});
		replicas.push(started);
		return started;
	};

	beforeAll(async () => {
		liveSeams = await loadLiveSessionSeams();
		participantSeams = await loadParticipantSeams();
		seams = await loadResponseSeams();
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = createRequestRedisConnection(redisUrl, "acceptance-responses-check");
		connections.push(redis);
		one = await replica();
		two = await replica();
	});

	afterAll(async () => {
		await Promise.all(replicas.map((r) => r.close()));
		const keys = [
			...(await redis.keys(`${keyPrefix}*`)),
			...(await Promise.all(sessionIds.map((id) => redis.keys(`engageed:results:${id}:*`)))).flat(),
		];
		if (keys.length > 0) {
			await redis.del(...keys);
		}
		await Promise.all(connections.map((connection) => connection.quit().catch(() => undefined)));
		await postgres?.close();
		await database?.drop();
	});

	/** Every stored response of a session, as plain values. */
	const responsesOf = async (sessionId: string) =>
		postgres.db
			.select({
				participant_id: responsesTable.participantId,
				question_id: responsesTable.questionId,
				collection_id: responsesTable.collectionId,
				answer: responsesTable.answer,
				created_at: responsesTable.createdAt,
				updated_at: responsesTable.updatedAt,
			})
			.from(responsesTable)
			.where(eq(responsesTable.sessionId, sessionId))
			.orderBy(asc(responsesTable.participantId), asc(responsesTable.questionId));
	const jobsFor = (sessionId: string, questionId: string) =>
		jobs.jobs.filter((job) => job.data.sessionId === sessionId && job.data.questionId === questionId);

	// REST calls, each through whichever replica is given.
	const setCurrent = (r: Replica, sessionId: string, who: SignedInInstructor, questionId: string | null) =>
		http(r).put(`/api/sessions/${sessionId}/current-question`).set("Cookie", who.cookie).send({ questionId });
	const end = (r: Replica, sessionId: string, who: SignedInInstructor) =>
		http(r).post(`/api/sessions/${sessionId}/end`).set("Cookie", who.cookie).send({});
	const currentQuestion = (r: Replica, cookie: string) => http(r).get("/api/participants/me/question").set("Cookie", cookie);
	const respond = (r: Replica, cookie: string, body: unknown) =>
		http(r).put("/api/participants/me/response").set("Cookie", cookie).send(body as object);
	const results = (r: Replica, cookie: string, sessionId: string, questionId: string) =>
		http(r).get(`/api/sessions/${sessionId}/questions/${questionId}/results`).set("Cookie", cookie);

	const instructor = (name: string) => signIn(one.app, oidc, name);

	/** A live session of a new collection of `who`'s with these MCQs (one by default), the first open unless `open` is false. */
	async function started(
		who: SignedInInstructor,
		inputs: object[] = [mcq("Which is a vector?")],
		{ open = true, title = "Week 8" }: { open?: boolean; title?: string } = {},
	) {
		const res = await http(one).post("/api/collections").set("Cookie", who.cookie).send({ title }).expect(201);
		const collection = collectionResponseSchema.parse(res.body).collection;
		const questions: McqQuestion[] = [];
		for (const input of inputs) {
			questions.push((await createQuestion(one.app, who, collection.id, input)) as Question as McqQuestion);
		}
		const startRes = await http(one).post(`/api/collections/${collection.id}/sessions`).set("Cookie", who.cookie).send({});
		expect(startRes.status, startRes.text).toBe(201);
		const session: Session = sessionSchema.parse(startRes.body.session);
		sessionIds.push(session.id);
		if (open) {
			expect((await setCurrent(one, session.id, who, questions[0].id)).status).toBe(200);
		}
		return { collection, questions, session };
	}

	/** Joins `session` as `name`; the participant and the cookie to send. */
	async function joined(session: Session, name = "Sam") {
		const res = await http(one).post("/api/participants").send({ joinCode: session.joinCode, displayName: name });
		expect(res.status, res.text).toBe(201);
		const token = participantToken(res);
		expect(token).toBeDefined();
		return { participant: participantSessionResponseSchema.parse(res.body).participant, cookie: `${PARTICIPANT_COOKIE_NAME}=${token}` };
	}

	/** The body of answering `question` with the options at `indexes`. */
	const answer = (question: McqQuestion, ...indexes: number[]) => ({
		questionId: question.id,
		answer: { type: "io.github.m-messer.engageed.mcq" as const, optionIds: indexes.map((index) => question.content.options[index].id) },
	});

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

	it("loads the F8 seams (createResponseStore, QuestionClosedError, createResultsQueue)", () => {
		expect(responseSeamProblems()).toEqual([]);
	});

	describe("criterion 1: GET /api/participants/me/question", () => {
		it("answers 200 with the open question's student view, without `correct`, and no answer yet, from either replica", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Which is a vector?", 4)]);
			const { cookie } = await joined(session);

			for (const r of [one, two]) {
				const res = await currentQuestion(r, cookie);
				expect(res.status, res.text).toBe(200);
				expect(res.body).toEqual({ question: studentView(questions[0]), phase: "open", answer: null, feedback: null });
				expect(res.text).not.toMatch(/correct/i);
				expect(res.text).not.toContain(questions[0].collectionId);
			}
		});

		it("shows allowMultiple as the instructor saved it, and single choice when they left it out", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Select all vectors", 3, true), mcq("Pick one", 3)]);
			const { cookie } = await joined(session);

			const multiple = await currentQuestion(one, cookie);
			expect(multiple.body.question.content.allowMultiple).toBe(true);
			await setCurrent(one, session.id, ada, questions[1].id);
			const single = await currentQuestion(one, cookie);
			expect(single.body.question).toEqual(studentView(questions[1]));
			expect(single.body.question.content.allowMultiple).toBe(false);
		});

		it("returns the participant's own stored answer, as stored, and not anyone else's", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");
			const sent = answer(questions[0], 1);
			// Sent upper case; stored and returned lower case, as the contract's id input does.
			const upper = { ...sent, answer: { ...sent.answer, optionIds: sent.answer.optionIds.map((id) => id.toUpperCase()) } };
			expect((await respond(one, sam.cookie, upper)).status).toBe(200);

			expect((await currentQuestion(two, sam.cookie)).body).toEqual({
				question: studentView(questions[0]),
				phase: "open",
				answer: sent.answer,
				feedback: null,
			});
			expect((await currentQuestion(two, kim.cookie)).body).toEqual({
				question: studentView(questions[0]),
				phase: "open",
				answer: null,
				feedback: null,
			});
		});

		it("answers { question: null, answer: null } between questions, after a close and once the session has ended", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Q1")], { open: false });
			const { cookie } = await joined(session);
			const empty = { question: null, phase: null, answer: null, feedback: null };

			expect((await currentQuestion(one, cookie)).body).toEqual(empty);
			await setCurrent(one, session.id, ada, questions[0].id);
			expect((await respond(one, cookie, answer(questions[0], 0))).status).toBe(200);
			await setCurrent(one, session.id, ada, null);
			const closed = await currentQuestion(one, cookie);
			expect(closed.status).toBe(200);
			expect(closed.body).toEqual(empty);
			await setCurrent(one, session.id, ada, questions[0].id);
			expect((await end(one, session.id, ada)).status).toBe(200);
			const ended = await currentQuestion(two, cookie);
			expect(ended.status, ended.text).toBe(200);
			expect(ended.body).toEqual(empty);
		});

		it("gives each question its own answer: a newly opened question has none, and reopening one shows its answer again", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Q1"), mcq("Q2")]);
			const { cookie } = await joined(session);
			expect((await respond(one, cookie, answer(questions[0], 2))).status).toBe(200);

			await setCurrent(one, session.id, ada, questions[1].id);
			expect((await currentQuestion(one, cookie)).body).toEqual({
				question: studentView(questions[1]),
				phase: "open",
				answer: null,
				feedback: null,
			});
			await setCurrent(one, session.id, ada, questions[0].id);
			expect((await currentQuestion(one, cookie)).body).toEqual({
				question: studentView(questions[0]),
				phase: "open",
				answer: answer(questions[0], 2).answer,
				feedback: null,
			});
		});

		it("answers 401 and clears the cookie once the participant or the session is gone, or the token pairs them wrongly", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const { session: other } = await started(ada, [mcq("Elsewhere")], { title: "Other" });
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");
			const crossed = mintToken({ p: kim.participant.id, s: other.id, e: nowSeconds() + 3600 }, TEST_PARTICIPANT_TOKEN.secret);
			await postgres.db.delete(participants).where(eq(participants.id, sam.participant.id));

			for (const cookie of [sam.cookie, `${PARTICIPANT_COOKIE_NAME}=${crossed}`]) {
				for (const res of [await currentQuestion(one, cookie), await respond(one, cookie, answer(questions[0], 0))]) {
					expectJsonError(res, 401);
					expect(clearedCookie(res, PARTICIPANT_COOKIE_NAME), String(res.headers["set-cookie"])).toBe(true);
				}
			}
			expect(await responsesOf(session.id)).toEqual([]);
			expect(await responsesOf(other.id)).toEqual([]);
		});
	});

	describe("criterion 2: PUT /api/participants/me/response", () => {
		it("answers 200 { answer, updatedAt } and stores one row for the participant, question, session and collection", async () => {
			const ada = await instructor("Ada");
			const { session, questions, collection } = await started(ada);
			const { cookie, participant } = await joined(session);

			const res = await respond(two, cookie, answer(questions[0], 1));

			expect(res.status, res.text).toBe(200);
			const body = submitResponseResponseSchema.strict().parse(res.body);
			expect(body.answer).toEqual(answer(questions[0], 1).answer);
			const rows = await responsesOf(session.id);
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				participant_id: participant.id,
				question_id: questions[0].id,
				collection_id: collection.id,
				answer: answer(questions[0], 1).answer,
			});
			expect(body.updatedAt).toBe(new Date(rows[0].updated_at).toISOString());
		});

		it("replaces the answer on a second PUT (last write wins), keeping one row and its created_at", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const { cookie } = await joined(session);

			const first = await respond(one, cookie, answer(questions[0], 0));
			const [before] = await responsesOf(session.id);
			const second = await respond(two, cookie, answer(questions[0], 2));

			expect(first.status).toBe(200);
			expect(second.status, second.text).toBe(200);
			const rows = await responsesOf(session.id);
			expect(rows).toHaveLength(1);
			expect(rows[0].answer).toEqual(answer(questions[0], 2).answer);
			expect(rows[0].created_at).toEqual(before.created_at);
			expect(Date.parse(second.body.updatedAt)).toBeGreaterThan(Date.parse(first.body.updatedAt));
			const tally = await results(one, ada.cookie, session.id, questions[0].id);
			expect(tally.status, tally.text).toBe(200);
			expect(tally.body.results).toMatchObject({ responseCount: 1, options: [{ count: 0 }, { count: 0 }, { count: 1 }] });
		});

		it("keeps one row when the same participant sends several answers at once, across both replicas", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const { cookie } = await joined(session);

			const all = await Promise.all(
				Array.from({ length: 8 }, (_, i) => respond(i % 2 === 0 ? one : two, cookie, answer(questions[0], i % 3))),
			);

			for (const res of all) {
				expect(res.status, res.text).toBe(200);
			}
			const rows = await responsesOf(session.id);
			expect(rows).toHaveLength(1);
			expect(all.map((res) => res.body.answer)).toContainEqual(rows[0].answer);
		});

		it("queues a results job { sessionId, questionId, seq } after each stored answer, seq counting up, with the batch delay", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");

			for (const [r, cookie, index] of [
				[one, sam.cookie, 0],
				[two, kim.cookie, 1],
				[one, sam.cookie, 2],
			] as const) {
				expect((await respond(r, cookie, answer(questions[0], index))).status).toBe(200);
			}

			const queued = jobsFor(session.id, questions[0].id);
			expect(queued.map((job) => resultsJobSchema.strict().parse(job.data))).toEqual([1, 2, 3].map((seq) => ({
				sessionId: session.id,
				questionId: questions[0].id,
				seq,
			})));
			for (const job of queued) {
				expect(job.options?.delay).toBe(BATCH_MS);
			}
			const key = resultsSeqKey(session.id, questions[0].id);
			expect(await redis.get(key)).toBe("3");
			const ttl = await redis.ttl(key);
			expect(ttl).toBeGreaterThan(0);
			expect(ttl).toBeLessThanOrEqual(RESULTS_KEY_TTL_SECONDS);
		});
	});

	describe("criterion 3: answering a question that is not open", () => {
		it("answers 409 QUESTION_CLOSED for another question of the collection, a question when none is open, and an unknown id", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Q1"), mcq("Q2")]);
			const { cookie } = await joined(session);

			expectJsonError(await respond(one, cookie, answer(questions[1], 0)), 409, QUESTION_CLOSED);
			expectJsonError(
				await respond(one, cookie, { questionId: randomUUID(), answer: answer(questions[0], 0).answer }),
				409,
				QUESTION_CLOSED,
			);
			await setCurrent(one, session.id, ada, null);
			expectJsonError(await respond(two, cookie, answer(questions[0], 0)), 409, QUESTION_CLOSED);

			expect(await responsesOf(session.id)).toEqual([]);
			expect(jobsFor(session.id, questions[0].id)).toEqual([]);
			expect(jobsFor(session.id, questions[1].id)).toEqual([]);
		});

		it("refuses a change after the close and keeps the answer sent while it was open", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const { cookie } = await joined(session);
			expect((await respond(one, cookie, answer(questions[0], 0))).status).toBe(200);
			const before = await responsesOf(session.id);
			await setCurrent(one, session.id, ada, null);

			expectJsonError(await respond(one, cookie, answer(questions[0], 1)), 409, QUESTION_CLOSED);

			expect(await responsesOf(session.id)).toEqual(before);
			expect(jobsFor(session.id, questions[0].id)).toHaveLength(1);
		});

		it("answers 409 for the question that was open when the session ended, and stores nothing", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const { cookie } = await joined(session);
			expect((await end(one, session.id, ada)).status).toBe(200);

			expectJsonError(await respond(two, cookie, answer(questions[0], 0)), 409, QUESTION_CLOSED);

			expect(await responsesOf(session.id)).toEqual([]);
			expect(jobsFor(session.id, questions[0].id)).toEqual([]);
		});

		it("answers 409 to a participant answering the question open in another session, and stores nothing in either", async () => {
			const ada = await instructor("Ada");
			const theirs = await started(ada, [mcq("Theirs")], { title: "Monday" });
			const mine = await started(ada, [mcq("Mine")], { title: "Tuesday" });
			const { cookie } = await joined(mine.session);

			expectJsonError(await respond(one, cookie, answer(theirs.questions[0], 0)), 409, QUESTION_CLOSED);

			expect(await responsesOf(theirs.session.id)).toEqual([]);
			expect(await responsesOf(mine.session.id)).toEqual([]);
		});
	});

	describe("criterion 4: an answer that does not fit the open question", () => {
		it("answers 400 to an unknown option id, another question's option and two options of a single-choice question, storing nothing", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Q1"), mcq("Q2")]);
			const { cookie } = await joined(session);
			const q1 = questions[0];

			for (const body of [
				{ questionId: q1.id, answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [randomUUID()] } },
				{ questionId: q1.id, answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [questions[1].content.options[0].id] } },
				{ questionId: q1.id, answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [q1.content.options[0].id, randomUUID()] } },
				answer(q1, 0, 1),
				{ questionId: q1.id, answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [] } },
				{ questionId: q1.id, answer: { type: "text", text: "Option 1" } },
			]) {
				expectJsonError(await respond(one, cookie, body), 400);
			}

			expect(await responsesOf(session.id)).toEqual([]);
			expect(jobsFor(session.id, q1.id)).toEqual([]);
		});

		it("leaves the answer already sent alone when a later one is refused", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const { cookie } = await joined(session);
			expect((await respond(one, cookie, answer(questions[0], 2))).status).toBe(200);
			const before = await responsesOf(session.id);

			expectJsonError(await respond(one, cookie, answer(questions[0], 0, 1)), 400);

			expect(await responsesOf(session.id)).toEqual(before);
		});

		it("accepts several options when the question allows more than one", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Select all that apply", 3, true)]);
			const { cookie } = await joined(session);

			const res = await respond(one, cookie, answer(questions[0], 0, 2));

			expect(res.status, res.text).toBe(200);
			expect((await responsesOf(session.id))[0].answer).toEqual(answer(questions[0], 0, 2).answer);
		});

		it("never lets a participant token reach an instructor route, the results route included", async () => {
			const ada = await instructor("Ada");
			const { session, questions, collection } = await started(ada);
			const { cookie } = await joined(session);
			const token = cookie.split("=")[1];

			for (const sent of [cookie, `engageed_session=${token}`]) {
				for (const res of [
					await results(one, sent, session.id, questions[0].id),
					await http(one).get(`/api/sessions/${session.id}`).set("Cookie", sent),
					await http(one).get(`/api/collections/${collection.id}/questions`).set("Cookie", sent),
					await setCurrent(one, session.id, { id: "", cookie: sent }, null),
				]) {
					expectJsonError(res, 401, NOT_SIGNED_IN);
				}
			}
		});
	});

	describe("criterion 5: limits and outages", () => {
		it("answers 429 TOO_MANY_RESPONSES with Retry-After past RESPONSE_MAX_PER_PARTICIPANT, per participant, storing nothing more", async () => {
			const limiterPrefix = `${keyPrefix}respond:${randomBytes(3).toString("hex")}:`;
			const limited = await replica({ responseMaxPerParticipant: 3, limiterPrefix });
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");

			for (const index of [0, 1, 2]) {
				expect((await respond(limited, sam.cookie, answer(questions[0], index))).status).toBe(200);
			}
			const refused = await respond(limited, sam.cookie, answer(questions[0], 0));

			expectJsonError(refused, 429, TOO_MANY_RESPONSES);
			const retryAfter = Number(refused.headers["retry-after"]);
			expect(Number.isInteger(retryAfter), String(refused.headers["retry-after"])).toBe(true);
			expect(retryAfter).toBeGreaterThanOrEqual(1);
			expect(retryAfter).toBeLessThanOrEqual(TEST_RESPONSE_LIMITS.responseWindowSeconds);
			const samRows = (await responsesOf(session.id)).filter((row) => row.participant_id === sam.participant.id);
			expect(samRows.map((row) => row.answer)).toEqual([answer(questions[0], 2).answer]);
			expect(jobsFor(session.id, questions[0].id)).toHaveLength(3);
			// Counted under the participant's own key; another participant is not held up, nor is reading the question.
			expect(await redis.exists(`${limiterPrefix}respond:participant:${sam.participant.id}`)).toBe(1);
			expect((await respond(limited, kim.cookie, answer(questions[0], 1))).status).toBe(200);
			expect((await currentQuestion(limited, sam.cookie)).status).toBe(200);
		});

		it("answers 503 when the rate limiter's Valkey is unreachable, and stores nothing", async () => {
			const down: RateLimiter = {
				attempt: () => Promise.reject(new DependencyUnavailableError("valkey", new Error("connect ECONNREFUSED"))),
				forgive: () => Promise.reject(new DependencyUnavailableError("valkey", new Error("connect ECONNREFUSED"))),
			};
			const limited = await replica({ limiter: down });
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const { cookie } = await joined(session);

			expectJsonError(await respond(limited, cookie, answer(questions[0], 0)), 503);

			expect(await responsesOf(session.id)).toEqual([]);
		});

		it("answers 503 when the results counter's Valkey is unreachable; the answer is stored and sending it again is safe", async () => {
			const unreachable = createRequestRedisConnection(`redis://127.0.0.1:${await closedPort()}`, "acceptance-responses-down");
			const outage = await replica({ resultsQueue: seams.createResultsQueue(unreachable, jobs, { batchMs: BATCH_MS }) });
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const { cookie } = await joined(session);

			const res = await respond(outage, cookie, answer(questions[0], 1));
			unreachable.disconnect();
			expectJsonError(res, 503);
			// ADR-009: the counter is incremented after the commit.
			expect((await responsesOf(session.id)).map((row) => row.answer)).toEqual([answer(questions[0], 1).answer]);
			expect(jobsFor(session.id, questions[0].id)).toEqual([]);

			expect((await respond(one, cookie, answer(questions[0], 1))).status).toBe(200);
			expect(await responsesOf(session.id)).toHaveLength(1);
			expect(jobsFor(session.id, questions[0].id)).toHaveLength(1);
		});

		it("answers 503 when the job cannot be added to the results queue", async () => {
			const failing = createRecordingJobQueue();
			failing.failing = new Error("Connection is closed.");
			const connection = createRequestRedisConnection(redisUrl, "acceptance-responses-queue-down");
			connections.push(connection);
			const outage = await replica({ resultsQueue: seams.createResultsQueue(connection, failing, { batchMs: BATCH_MS }) });
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const { cookie } = await joined(session);

			expectJsonError(await respond(outage, cookie, answer(questions[0], 0)), 503);
		});
	});

	describe("criterion 7: GET /api/sessions/:sessionId/questions/:questionId/results", () => {
		it("answers the owner's tally of the open question: a count per option in display order, responseCount and version", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const q = questions[0];
			const people = [await joined(session, "Sam"), await joined(session, "Kim"), await joined(session, "Lee")];
			for (const [person, index] of [
				[people[0], 0],
				[people[1], 2],
				[people[2], 2],
				// Lee changes their mind: counted once, under the new answer.
				[people[2], 0],
			] as const) {
				expect((await respond(one, person.cookie, answer(q, index))).status).toBe(200);
			}

			for (const r of [one, two]) {
				const res = await results(r, ada.cookie, session.id, q.id);
				expect(res.status, res.text).toBe(200);
				expect(questionResultsResponseSchema.parse(res.body)).toEqual(res.body);
				expect(res.body).toEqual({
					results: {
						sessionId: session.id,
						questionId: q.id,
						type: "io.github.m-messer.engageed.mcq",
						// Four answers were stored, so the counter, and the version, is at 4.
						version: 4,
						responseCount: 3,
						options: [
							{ optionId: q.content.options[0].id, count: 2 },
							{ optionId: q.content.options[1].id, count: 0 },
							{ optionId: q.content.options[2].id, count: 1 },
						],
					},
					// The question as this session showed it (ADR-010); answered, and open now.
					// Its updatedAt is when the session's version was made, no earlier than the question's.
					question: { ...q, hasResponses: true, inUse: true, updatedAt: res.body.question.updatedAt },
				});
				expect(Date.parse(res.body.question.updatedAt)).toBeGreaterThanOrEqual(Date.parse(q.updatedAt));
			}
		});

		it("still answers the same tally once the question is closed, and once the session has ended", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Q1"), mcq("Q2")]);
			const { cookie } = await joined(session);
			expect((await respond(one, cookie, answer(questions[0], 1))).status).toBe(200);
			const open = await results(one, ada.cookie, session.id, questions[0].id);
			expect(open.status, open.text).toBe(200);

			await setCurrent(one, session.id, ada, questions[1].id);
			const closed = await results(two, ada.cookie, session.id, questions[0].id);
			expect((await end(one, session.id, ada)).status).toBe(200);
			const ended = await results(one, ada.cookie, session.id, questions[0].id);

			for (const res of [closed, ended]) {
				expect(res.status, res.text).toBe(200);
				expect(res.body.results).toEqual(open.body.results);
				// The same question, no longer on screen.
				expect(res.body.question).toEqual({ ...open.body.question, inUse: false });
			}
			expect(open.body.results).toMatchObject({ responseCount: 1, version: 1 });
		});

		it("answers zero counts, responseCount 0 and version 0 for a question of the session nobody has answered", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Q1"), mcq("Q2", 2)]);

			const res = await results(one, ada.cookie, session.id, questions[1].id);

			expect(res.status, res.text).toBe(200);
			expect(res.body).toEqual({
				results: {
					sessionId: session.id,
					questionId: questions[1].id,
					type: "io.github.m-messer.engageed.mcq",
					version: 0,
					responseCount: 0,
					options: questions[1].content.options.map((option) => ({ optionId: option.id, count: 0 })),
				},
				question: questions[1],
			});
		});

		it("counts only this session's answers when the collection has been run before", async () => {
			const ada = await instructor("Ada");
			const first = await started(ada);
			const { cookie } = await joined(first.session);
			expect((await respond(one, cookie, answer(first.questions[0], 0))).status).toBe(200);
			expect((await end(one, first.session.id, ada)).status).toBe(200);
			const again = await http(one).post(`/api/collections/${first.collection.id}/sessions`).set("Cookie", ada.cookie).send({});
			expect(again.status, again.text).toBe(201);
			const second = sessionSchema.parse(again.body.session);
			sessionIds.push(second.id);

			const res = await results(one, ada.cookie, second.id, first.questions[0].id);

			expect(res.status, res.text).toBe(200);
			expect(res.body.results).toMatchObject({ sessionId: second.id, responseCount: 0, version: 0 });
		});

		it("answers another instructor 404, identical to a session that does not exist, and changes nothing of the owner's", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { session, questions } = await started(ada);
			const { cookie } = await joined(session);
			expect((await respond(one, cookie, answer(questions[0], 0))).status).toBe(200);
			const rowsBefore = await responsesOf(session.id);
			const owners = await results(one, ada.cookie, session.id, questions[0].id);
			expect(owners.status, owners.text).toBe(200);
			const tallyBefore = owners.body;
			const q = questions[0].id;

			const bobs = await results(two, bob.cookie, session.id, q);
			const missing = await results(two, bob.cookie, randomUUID(), q);
			const bobsUnknownQuestion = await results(one, bob.cookie, session.id, randomUUID());
			const missingUnknownQuestion = await results(one, bob.cookie, randomUUID(), randomUUID());

			expectJsonError(bobs, 404);
			expect(snapshot(bobs)).toEqual(snapshot(missing));
			expectJsonError(bobsUnknownQuestion, 404);
			expect(snapshot(bobsUnknownQuestion)).toEqual(snapshot(missingUnknownQuestion));
			expect(await responsesOf(session.id)).toEqual(rowsBefore);
			expect((await results(one, ada.cookie, session.id, q)).body).toEqual(tallyBefore);
		});

		it("answers 404 for a question that is not in the session's collection, the same as for one that does not exist", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { session, questions } = await started(ada);
			const elsewhere = await started(ada, [mcq("Another collection")], { title: "Other" });
			const bobs = await started(bob, [mcq("Bob's")], { title: "Bob's" });
			// The session's own question is found, so the 404s below are the route's, not a missing route's.
			const own = await results(one, ada.cookie, session.id, questions[0].id);
			expect(own.status, own.text).toBe(200);

			const unknown = await results(one, ada.cookie, session.id, randomUUID());
			expectJsonError(unknown, 404);
			for (const questionId of [elsewhere.questions[0].id, bobs.questions[0].id]) {
				const res = await results(one, ada.cookie, session.id, questionId);
				expect(snapshot(res)).toEqual(snapshot(unknown));
			}
		});

		it("answers 404 to ids that are not UUIDs, and 401 when signed out", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const own = await results(one, ada.cookie, session.id, questions[0].id);
			expect(own.status, own.text).toBe(200);

			expectJsonError(await results(one, ada.cookie, "abc", questions[0].id), 404);
			expectJsonError(await results(one, ada.cookie, session.id, "abc"), 404);
			expectJsonError(await http(one).get(`/api/sessions/${session.id}/questions/${questions[0].id}/results`), 401, NOT_SIGNED_IN);
		});
	});

	describe("criterion 10: a question that allows more than one option", () => {
		it("counts every option each participant chose, and responseCount counts participants", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Select all vectors", 3, true)]);
			const q = questions[0];
			const choices = [[0, 1], [1], [0, 1, 2]];
			for (const [i, indexes] of choices.entries()) {
				const { cookie } = await joined(session, `Student ${i}`);
				expect((await respond(i % 2 === 0 ? one : two, cookie, answer(q, ...indexes))).status).toBe(200);
			}

			const res = await results(one, ada.cookie, session.id, q.id);

			expect(res.status, res.text).toBe(200);
			expect(res.body.results).toMatchObject({
				responseCount: 3,
				version: 3,
				options: [
					{ optionId: q.content.options[0].id, count: 2 },
					{ optionId: q.content.options[1].id, count: 3 },
					{ optionId: q.content.options[2].id, count: 1 },
				],
			});
		});
	});
});
