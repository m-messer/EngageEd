import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { Redis } from "ioredis";
import { Queue } from "bullmq";
import { eq } from "drizzle-orm";
import { collectionResponseSchema, participantSessionResponseSchema, type QuestionEnvelope as Question, type QuestionResultsEnvelope as QuestionResults, responseCountUpdateSchema, RESULTS_KEY_TTL_SECONDS, RESULTS_QUEUE_NAME, type ResultsJob, resultsDoneKey, resultsSeqKey, sessionSchema, type Session } from "@engageed/shared";
import { mcqResultsSchema, type McqQuestion, type McqResults } from "@engageed/plugin-mcq";
import { collections, databaseNow, participants, questions, sessions, touchUpdatedAt, users } from "@engageed/db";
// The API as two replicas run it, from the API's own sources and test support,
// so the push is proven to reach a real instructor socket through the Redis
// adapter, and a real student socket is proven never to get it.
import { createRealtime } from "../../../api/src/realtime";
import { createParticipantsRouter } from "../../../api/src/routes/participants";
import { installedRegistry } from "../../../api/src/registry";
import { createPresentersRouter } from "../../../api/src/routes/presenters";
import { createPresenterScreenService } from "../../../api/src/services/presenter-screen";
import { createPresenterStore } from "../../../api/src/services/presenters";
import { createCollectionSessionsRouter, createSessionsRouter } from "../../../api/src/routes/sessions";
import { createLiveSessionStore } from "../../../api/src/services/live-sessions";
import { createParticipantStore } from "../../../api/src/services/participants";
import type { QaStore } from "../../../api/src/services/qa";
import { createPostgres, type Postgres } from "../../../api/src/services/postgres";
import { createRequestRedisConnection } from "../../../api/src/services/redis";
import { createResponseStore } from "../../../api/src/services/responses";
import { createResultsQueue } from "../../../api/src/services/results-queue";
import { createFakeOidc } from "../../../api/tests/support/auth";
import { signIn, type SignedInInstructor } from "../../../api/tests/support/collections";
import {
	http,
	type LiveSessionSeams,
	quietPeriod,
	type Replica,
	startReplica,
	watcher,
	type Watcher,
} from "../../../api/tests/support/live-sessions";
import {
	PARTICIPANT_COOKIE_NAME,
	type ParticipantSeams,
	participantToken,
} from "../../../api/tests/support/participants";
import { pairProjector } from "../../../api/tests/support/presenters";
import { createQuestion, mcqInput } from "../../../api/tests/support/questions";
import { TEST_RESPONSE_LIMITS } from "../../../api/tests/support/responses";
import {
	closedPort,
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../../api/tests/support/services";
import { loadResultsSeams, resultsSeamProblems, type ResultsSeams, type StartedWorker } from "../support/results";
import { insertPinnedResponse } from "../../../api/tests/support/pins";
import { valkeyDatabase } from "../../../api/tests/support/processes";
import { valkeyDatabaseOf } from "../../../api/tests/support/valkey-databases";

// Acceptance tests for F8 "responses", worker slice, criteria 8-10 end to
// end (ADR-009): the real worker (startWorker with its BullMQ consumer, see
// tests/support/results.ts) on live Postgres and Valkey, fed by two real API
// replicas whose producer adds real BullMQ jobs, pushing through the
// redis-emitter to instructor sockets on either replica. Uses the same
// services and the same variables as the API's live specs (TEST_DATABASE_URL,
// TEST_REDIS_URL, REQUIRE_TEST_SERVICES); skipped when Postgres or Valkey does
// not answer, unless REQUIRE_TEST_SERVICES=1.
//
// Everything here uses a Valkey database of its own on that server
// (tests/support/valkey-databases.ts in the API), so neither a worker of the
// compose stack (on database 0) nor another spec's worker can take these jobs. Socket.IO's pub/sub
// channels are shared by every database, so the push still reaches the
// replicas' adapters.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

const isolatedRedisUrl = valkeyDatabase(redisUrl, valkeyDatabaseOf(import.meta.filename));

describe.runIf(servicesRequired && !reachable)("results worker (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const BATCH_MS = 150;
const CONCURRENCY = 4;
/** Criterion 8's "within ~1s", with room for a slow CI machine. */
const PUSH_WITHIN_MS = 1500;
/** Each end-to-end test's own timeout: joins, answers and waiting for pushes. */
const LIVE_TEST_MS = 30_000;

type Push = { at: number; results: QuestionResults };

/** An MCQ request body with `count` options (the first correct), and `allowMultiple` when given. */
function mcq(prompt: string, count = 3, allowMultiple?: boolean) {
	const body = mcqInput(prompt, count);
	return allowMultiple === undefined ? body : { ...body, content: { ...body.content, allowMultiple } };
}

describe.skipIf(!reachable)("the results worker against live Postgres, Valkey and two API replicas", () => {
	const keyPrefix = `engageed:worker-results:${randomBytes(4).toString("hex")}:`;
	const connections: Redis[] = [];
	const replicas: Replica[] = [];
	const watchers: Watcher[] = [];
	const queues: Queue[] = [];
	const sessionIds: string[] = [];
	const oidc = createFakeOidc();
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let seams: ResultsSeams;
	let redis: Redis;
	let left: Replica;
	let right: Replica;
	// The worker under test and what it was given.
	let worker: StartedWorker | undefined;
	let workerStartError: unknown;
	let pool: Pool;
	let workerRedis: Redis;
	let workerConnection: Redis;

	/** One API replica as src/index.ts builds it: the real producer on a real BullMQ queue. */
	const replica = async () => {
		// Imported statically: the API support's dynamic loader cannot reach the
		// API's sources from this workspace, and the F6 modules exist.
		const liveSeams = {
			createLiveSessionStore,
			createCollectionSessionsRouter,
			createSessionsRouter,
			createRealtime,
		} as unknown as LiveSessionSeams;
		const queueConnection = new Redis(isolatedRedisUrl, { maxRetriesPerRequest: null });
		queueConnection.on("error", () => undefined);
		connections.push(queueConnection);
		const jobs = new Queue<ResultsJob>(RESULTS_QUEUE_NAME, { connection: queueConnection });
		queues.push(jobs);
		const producerRedis = createRequestRedisConnection(isolatedRedisUrl, "worker-acceptance-producer");
		connections.push(producerRedis);
		const responses = createResponseStore(postgres.db);
		const resultsQueue = createResultsQueue(producerRedis, jobs, { batchMs: BATCH_MS });
		// startReplica mounts the participants router and gives Socket.IO the
		// participant store; this one also answers PUT /me/response.
		const participants: ParticipantSeams = {
			createParticipantStore: (db) => createParticipantStore(db),
			createParticipantsRouter: (options) =>
				createParticipantsRouter({
					...options,
					participants: options.participants as ReturnType<typeof createParticipantStore>,
					// F18: never reached, as these specs ask no audience questions.
					qa: options.qa as QaStore | undefined,
					limits: { ...options.limits, ...TEST_RESPONSE_LIMITS, previewMaxPerParticipant: 1000, previewWindowSeconds: 60 },
					responses,
					resultsQueue,
					answerPreviews: {
						preview: async () => {
							throw new Error("this spec never previews an answer");
						},
					},
				}),
		};
		const started = await startReplica({
			postgres,
			redisUrl: isolatedRedisUrl,
			keyPrefix,
			oidc,
			seams: liveSeams,
			connections,
			realtimeRedis: true,
			participants,
			results: { responses, resultsQueue },
			// F19: the presenter routes and the presenter room, as src/index.ts wires them.
			presenter: {
				presenters: createPresenterStore(postgres.db, { redis: producerRedis, keyPrefix }),
				screens: createPresenterScreenService(postgres.db, { registry: installedRegistry(), resultsQueue, log: () => undefined }),
				createPresentersRouter,
			},
		});
		replicas.push(started);
		return started;
	};

	beforeAll(async () => {
		seams = await loadResultsSeams();
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = new Redis(isolatedRedisUrl);
		redis.on("error", () => undefined);
		connections.push(redis);
		left = await replica();
		right = await replica();

		pool = new Pool({ connectionString: database.url });
		pool.on("error", () => undefined);
		workerRedis = new Redis(isolatedRedisUrl);
		workerRedis.on("error", () => undefined);
		workerConnection = new Redis(isolatedRedisUrl, { maxRetriesPerRequest: null });
		workerConnection.on("error", () => undefined);
		try {
			worker = seams.startWorker({
				connection: workerConnection,
				log: () => undefined,
				results: { pool, redis: workerRedis, concurrency: CONCURRENCY },
			});
			await worker.ready;
		} catch (error) {
			workerStartError = error;
		}
	});

	afterAll(async () => {
		for (const w of watchers.splice(0)) {
			w.close();
		}
		await worker?.stop().catch(() => undefined);
		if (!pool.ended) {
			await pool.end().catch(() => undefined);
		}
		for (const connection of [workerRedis, workerConnection]) {
			if (connection.status !== "end") {
				connection.disconnect();
			}
		}
		await Promise.all(replicas.map((r) => r.close()));
		// Database 15's queue is this spec's alone: leave no job for the next run's worker.
		await queues[0]?.obliterate({ force: true }).catch(() => undefined);
		await Promise.all(queues.map((queue) => queue.close().catch(() => undefined)));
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

	const instructor = (name: string) => signIn(left.app, oidc, name);

	const setCurrent = (r: Replica, sessionId: string, who: SignedInInstructor, questionId: string | null) =>
		http(r).put(`/api/sessions/${sessionId}/current-question`).set("Cookie", who.cookie).send({ questionId });

	/** A live session of a new collection of `who`'s with these MCQs, the first one open. */
	async function started(who: SignedInInstructor, inputs: object[] = [mcq("Which is a vector?")]) {
		const res = await http(left).post("/api/collections").set("Cookie", who.cookie).send({ title: "Week 8" }).expect(201);
		const collection = collectionResponseSchema.parse(res.body).collection;
		const questions: McqQuestion[] = [];
		for (const input of inputs) {
			questions.push((await createQuestion(left.app, who, collection.id, input)) as Question as McqQuestion);
		}
		const startRes = await http(left).post(`/api/collections/${collection.id}/sessions`).set("Cookie", who.cookie).send({});
		expect(startRes.status, startRes.text).toBe(201);
		const session: Session = sessionSchema.parse(startRes.body.session);
		sessionIds.push(session.id);
		expect((await setCurrent(left, session.id, who, questions[0].id)).status).toBe(200);
		return { collection, questions, session };
	}

	/** Joins `session` as `name`; the participant's `name=value` cookie. */
	async function joined(session: Session, name = "Sam") {
		const res = await http(left).post("/api/participants").send({ joinCode: session.joinCode, displayName: name });
		expect(res.status, res.text).toBe(201);
		participantSessionResponseSchema.parse(res.body);
		const token = participantToken(res);
		expect(token, "no participant cookie").toBeDefined();
		return `${PARTICIPANT_COOKIE_NAME}=${token}`;
	}

	/** Answers `question` with the options at `indexes` through `r`; must be accepted. */
	async function answer(r: Replica, cookie: string, question: McqQuestion, ...indexes: number[]) {
		const res = await http(r)
			.put("/api/participants/me/response")
			.set("Cookie", cookie)
			.send({ questionId: question.id, answer: { type: "io.github.m-messer.engageed.mcq", optionIds: indexes.map((i) => question.content.options[i].id) } });
		expect(res.status, res.text).toBe(200);
		return Date.now();
	}

	/** A socket that records every session:results it receives. */
	async function recording(r: Replica, cookie: string) {
		const w = await watcher(r.url, { cookie });
		watchers.push(w);
		const pushes: Push[] = [];
		w.socket.on("session:results", (results) => {
			pushes.push({ at: Date.now(), results });
		});
		return { ...w, pushes };
	}

	/** An instructor's socket, watching `sessionId` (so in its instructor room). */
	async function instructorWatching(r: Replica, who: SignedInInstructor, sessionId: string) {
		const w = await recording(r, who.cookie);
		expect(await w.watch(sessionId)).toMatchObject({ ok: true });
		return w;
	}

	/** A student's socket, watching their session (so in its student room). */
	async function studentWatching(r: Replica, cookie: string) {
		const w = await recording(r, cookie);
		expect(await w.studentWatch()).toMatchObject({ ok: true });
		return w;
	}

	/** Resolves with the first push matching `predicate` (already received or still to come), or rejects after `ms`. */
	async function pushMatching(pushes: Push[], predicate: (results: QuestionResults) => boolean, ms: number, what: string) {
		const deadline = Date.now() + ms;
		for (;;) {
			const found = pushes.find((push) => predicate(push.results));
			if (found) {
				return found;
			}
			if (Date.now() > deadline) {
				throw new Error(`no session:results ${what} within ${ms}ms; got ${JSON.stringify(pushes.map((p) => p.results))}`);
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	}

	const counts = (results: QuestionResults) => (results as McqResults).options.map((option) => option.count);

	it("starts: src/results.ts and startWorker exist as tests/support/results.ts documents", () => {
		expect(resultsSeamProblems()).toEqual([]);
		expect(workerStartError).toBeUndefined();
	});

	describe("criterion 8: each accepted answer is pushed to the instructor room, across two replicas", () => {
		it("reaches the instructor on either replica within ~1s, with the tally, and never a student or another session's watcher", async () => {
			const ada = await instructor("Ada");
			const { session, questions: [q] } = await started(ada);
			const other = await started(ada, [mcq("Another session's question?")]);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");

			const onLeft = await instructorWatching(left, ada, session.id);
			const onRight = await instructorWatching(right, ada, session.id);
			const watchingOther = await instructorWatching(right, ada, other.session.id);
			const students = [await studentWatching(left, sam), await studentWatching(right, kim)];

			const sentAt = await answer(left, sam, q, 1);
			const first = await pushMatching(onRight.pushes, () => true, PUSH_WITHIN_MS + 2000, "for the first answer");
			expect(first.at - sentAt, "how long the push took").toBeLessThanOrEqual(PUSH_WITHIN_MS);
			expect(mcqResultsSchema.safeParse(first.results).success, JSON.stringify(first.results)).toBe(true);
			expect(first.results).toEqual({
				sessionId: session.id,
				questionId: q.id,
				version: 1,
				type: "io.github.m-messer.engageed.mcq",
				options: q.content.options.map((option, i) => ({ optionId: option.id, count: i === 1 ? 1 : 0 })),
				responseCount: 1,
			});
			await pushMatching(onLeft.pushes, (r) => r.version === 1, PUSH_WITHIN_MS, "on the other replica");

			// Changing the answer, through the other replica, is pushed too: the counts move.
			const changedAt = await answer(right, sam, q, 2);
			const second = await pushMatching(onLeft.pushes, (r) => r.version >= 2, PUSH_WITHIN_MS + 2000, "for the changed answer");
			expect(second.at - changedAt).toBeLessThanOrEqual(PUSH_WITHIN_MS);
			expect(counts(second.results)).toEqual([0, 0, 1]);
			expect(second.results.responseCount).toBe(1);

			await quietPeriod(600);
			for (const student of students) {
				expect(student.pushes).toEqual([]);
			}
			expect(watchingOther.pushes).toEqual([]);
		}, LIVE_TEST_MS);
	});

	describe("criterion 9: a burst of answers ends in a push that counts every one", () => {
		it(`answers from 40 participants, half arriving while the first are tallied, end at the final seq with all 40 (concurrency ${CONCURRENCY})`, async () => {
			const N = 40;
			const ada = await instructor("Ada");
			const { session, questions: [q] } = await started(ada);
			const cookies: string[] = [];
			for (let i = 0; i < N; i++) {
				cookies.push(await joined(session, `Student ${i}`));
			}
			const onRight = await instructorWatching(right, ada, session.id);
			const choice = (i: number) => i % 3;
			const send = (from: number, to: number) =>
				Promise.all(cookies.slice(from, to).map((cookie, i) => answer((from + i) % 2 ? left : right, cookie, q, choice(from + i))));

			await send(0, N / 2);
			// The first half's jobs come due after BATCH_MS; send the rest while they are being tallied.
			await new Promise((resolve) => setTimeout(resolve, BATCH_MS + 30));
			await send(N / 2, N);

			const finalSeq = Number(await redis.get(resultsSeqKey(session.id, q.id)));
			expect(finalSeq, "the API counted every answer").toBe(N);
			const last = await pushMatching(onRight.pushes, (r) => r.version >= finalSeq, 8000, `with version ${finalSeq}`);
			await quietPeriod(600);

			// What a client that keeps the highest version shows: every answer.
			const kept = onRight.pushes.reduce((best, push) => (push.results.version > best.results.version ? push : best));
			expect(kept.results.version).toBe(finalSeq);
			expect(last.results.version).toBe(finalSeq);
			const expected = [0, 1, 2].map((option) => Array.from({ length: N }, (_, i) => choice(i)).filter((c) => c === option).length);
			for (const push of onRight.pushes.filter((p) => p.results.version === finalSeq)) {
				expect(push.results.responseCount).toBe(N);
				expect(counts(push.results)).toEqual(expected);
			}
			// Every push covers at least every answer up to its version (one answer per participant here).
			for (const { results } of onRight.pushes) {
				expect(mcqResultsSchema.safeParse(results).success).toBe(true);
				expect(results.responseCount, `version ${results.version}`).toBeGreaterThanOrEqual(results.version);
			}
			// Jobs a tally already covered were skipped: a burst is not tallied once per answer.
			expect(onRight.pushes.length).toBeLessThan(N);
			expect(Number(await redis.get(resultsDoneKey(session.id, q.id)))).toBe(finalSeq);
		}, LIVE_TEST_MS);
	});

	describe("criterion 10: a question that allows several options", () => {
		it("counts every option each participant chose, and responseCount counts participants", async () => {
			const ada = await instructor("Ada");
			const { session, questions: [q] } = await started(ada, [mcq("Which are vectors?", 3, true)]);
			const [a, b, c] = [await joined(session, "A"), await joined(session, "B"), await joined(session, "C")];
			const onLeft = await instructorWatching(left, ada, session.id);

			await Promise.all([answer(left, a, q, 0, 1), answer(right, b, q, 1, 2), answer(left, c, q, 1)]);

			const last = await pushMatching(onLeft.pushes, (r) => r.version >= 3, 5000, "with version 3");
			expect(counts(last.results)).toEqual([1, 3, 1]);
			expect(last.results.responseCount).toBe(3);
		}, LIVE_TEST_MS);
	});

	describe("the worker's Valkey counters", () => {
		it("read 0 for counters that do not exist, and seq as the API increments it", async () => {
			const counters = seams.createResultsCounters(workerRedis);
			const [s, q] = [randomUUID(), randomUUID()];
			sessionIds.push(s);

			expect(await counters.done(s, q)).toBe(0);
			expect(await counters.seq(s, q)).toBe(0);
			await redis.incr(resultsSeqKey(s, q));
			await redis.incr(resultsSeqKey(s, q));
			expect(await counters.seq(s, q)).toBe(2);
		});

		it("mark done as the highest version given, never lower, with the counters' TTL", async () => {
			const counters = seams.createResultsCounters(workerRedis);
			const [s, q] = [randomUUID(), randomUUID()];
			sessionIds.push(s);

			for (const version of [3, 9, 5, 1]) {
				await counters.markDone(s, q, version);
			}

			expect(await redis.get(resultsDoneKey(s, q))).toBe("9");
			expect(await counters.done(s, q)).toBe(9);
			const ttl = await redis.ttl(resultsDoneKey(s, q));
			expect(ttl).toBeGreaterThan(0);
			expect(ttl).toBeLessThanOrEqual(RESULTS_KEY_TTL_SECONDS);
		});

		it("mark done atomically: many at once leave the highest", async () => {
			const counters = seams.createResultsCounters(workerRedis);
			const others = Array.from({ length: 4 }, () => new Redis(isolatedRedisUrl));
			connections.push(...others);
			const [s, q] = [randomUUID(), randomUUID()];
			sessionIds.push(s);
			const versions = Array.from({ length: 60 }, (_, i) => ((i * 37) % 60) + 1);

			await Promise.all(
				versions.map((version, i) =>
					(i % 5 === 0 ? counters : seams.createResultsCounters(others[i % others.length])).markDone(s, q, version),
				),
			);

			expect(await redis.get(resultsDoneKey(s, q))).toBe("60");
		});
	});

	describe("the worker's Postgres reads", () => {
		/** A collection with two questions, an ended and a live session of it, and answers in both. */
		async function seeded() {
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
				.values({ ownerId, title: "Reads" })
				.returning({ id: collections.id });
			const content = { allowMultiple: true, options: [0, 1].map((i) => ({ id: randomUUID(), text: `Option ${i}`, correct: i === 0 })) };
			const questionIds: string[] = [];
			for (const position of [0, 1]) {
				const [{ id }] = await postgres.db
					.insert(questions)
					.values({ collectionId, type: "io.github.m-messer.engageed.mcq", position, prompt: "Which?", content })
					.returning({ id: questions.id });
				questionIds.push(id);
			}
			const sessionIdsHere: string[] = [];
			for (const status of ["ended", "live"] as const) {
				const [{ id }] = await postgres.db
					.insert(sessions)
					.values({
						ownerId,
						collectionId,
						joinCode: randomBytes(4).toString("hex").toUpperCase(),
						status,
						startedAt: databaseNow(),
						endedAt: status === "ended" ? databaseNow() : null,
					})
					.returning({ id: sessions.id });
				sessionIdsHere.push(id);
			}
			const answerIn = async (sessionId: string, questionId: string, optionIndex: number) => {
				const [{ id: participantId }] = await postgres.db
					.insert(participants)
					.values({ sessionId, displayName: "Sam" })
					.returning({ id: participants.id });
				const answer = { type: "io.github.m-messer.engageed.mcq", optionIds: [content.options[optionIndex].id] };
				await insertPinnedResponse(postgres.db, { sessionId, collectionId, participantId, questionId, answer });
				return answer;
			};
			const [ended, live] = sessionIdsHere;
			const [q1, q2] = questionIds;
			const wanted = [await answerIn(live, q1, 0), await answerIn(live, q1, 1)];
			await answerIn(ended, q1, 0);
			await answerIn(live, q2, 1);
			return { ended, live, q1, q2, content, wanted };
		}

		it("read the question of the session's collection, and only that session's answers to it", async () => {
			const db = seams.createResultsDatabase(pool);
			const { live, q1, content, wanted } = await seeded();

			expect(await db.question(live, q1)).toEqual({ type: "io.github.m-messer.engageed.mcq", contentVersion: 1, content });
			const answers = await db.answers(live, q1);
			expect([...answers].sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)))).toEqual(
				[...wanted].sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))),
			);
		});

		it("read no question for an unknown id or another collection's question, and no answers", async () => {
			const db = seams.createResultsDatabase(pool);
			const mine = await seeded();
			const theirs = await seeded();

			expect(await db.question(mine.live, randomUUID())).toBeNull();
			expect(await db.question(mine.live, theirs.q1)).toBeNull();
			expect(await db.answers(mine.live, theirs.q1)).toEqual([]);
		});

		it("reject when Postgres does not answer", async () => {
			const down = new Pool({ connectionString: `postgres://u:p@127.0.0.1:${await closedPort()}/db`, connectionTimeoutMillis: 1000 });
			down.on("error", () => undefined);
			try {
				const db = seams.createResultsDatabase(down);
				await expect(db.question(randomUUID(), randomUUID())).rejects.toBeDefined();
				await expect(db.answers(randomUUID(), randomUUID())).rejects.toBeDefined();
			} finally {
				await down.end().catch(() => undefined);
			}
		});
	});

	// F10 "question versions", db-pinning slice, criterion 2 (ADR-010): the
	// tally reads the version the session pins, not the question's head. An
	// open question cannot be edited through the API, so these tests change
	// the questions row directly, standing in for a head that has moved on
	// since the session pinned its version.
	describe("F10 criterion 2: the tally reads the version the session pins", () => {
		/** Rewrites the head: a new prompt, the third option replaced by a new one, updated_at moved as touchUpdatedAt does. */
		async function moveHead(question: McqQuestion) {
			const [first, second] = question.content.options;
			const content = {
				allowMultiple: question.content.allowMultiple,
				options: [first, { ...second, text: `${second.text} (edited)` }, { id: randomUUID(), text: "A new option", correct: false }],
			};
			await postgres.db
				.update(questions)
				.set({ prompt: `${question.prompt} (edited)`, content, updatedAt: touchUpdatedAt(questions) })
				.where(eq(questions.id, question.id));
		}

		it("pushes the pinned version's options when the question's row has changed since the session opened it", async () => {
			const ada = await instructor("Ada");
			const { session, questions: [question] } = await started(ada);
			const sam = await joined(session, "Sam");
			const onLeft = await instructorWatching(left, ada, session.id);
			await moveHead(question);

			await answer(right, sam, question, 0);

			const pushed = await pushMatching(onLeft.pushes, (results) => results.version >= 1, PUSH_WITHIN_MS + 2000, "for the answer");
			expect(pushed.results).toEqual({
				sessionId: session.id,
				questionId: question.id,
				version: 1,
				type: "io.github.m-messer.engageed.mcq",
				options: question.content.options.map((option, index) => ({ optionId: option.id, count: index === 0 ? 1 : 0 })),
				responseCount: 1,
			});
		}, LIVE_TEST_MS);

		it("reads the pinned version's type and content for the session's question, not the head's", async () => {
			const resultsDatabase = seams.createResultsDatabase(pool);
			const ada = await instructor("Ada");
			const { session, questions: [question] } = await started(ada);
			await moveHead(question);

			expect(await resultsDatabase.question(session.id, question.id)).toEqual({ type: "io.github.m-messer.engageed.mcq", contentVersion: 1, content: question.content });
		});
	});

	describe("F19 criterion 9: what each room receives through a session (ADR-017)", () => {
		type Received = { step: string; event: string; payload: QuestionResults & { responseCount: number } };

		it("gives the presenter room session:state, session:responseCount after every tally, and session:results only while shown or revealed; the shared room neither; no names", async () => {
			const ada = await instructor("Ada");
			const created = await http(left).post("/api/collections").set("Cookie", ada.cookie).send({ title: "Week 12" }).expect(201);
			const collectionId = collectionResponseSchema.parse(created.body).collection.id;
			const [first, second] = [await createQuestion(left.app, ada, collectionId, mcq("First?")), await createQuestion(left.app, ada, collectionId, mcq("Second?"))] as McqQuestion[];
			const startRes = await http(left).post(`/api/collections/${collectionId}/sessions`).set("Cookie", ada.cookie).send({});
			expect(startRes.status, startRes.text).toBe(201);
			const session = sessionSchema.parse(startRes.body.session);
			sessionIds.push(session.id);
			const names = ["Quillon Presenterproof", "Ottoline Namecheck"];
			const [sam, kim] = [await joined(session, names[0]), await joined(session, names[1])];
			// What the API does after an answer's check (ADR-013): a tally with no new answer, which can come after close or reveal.
			const producerRedis = createRequestRedisConnection(isolatedRedisUrl, "worker-acceptance-presenter");
			connections.push(producerRedis);
			const retally = (questionId: string) => createResultsQueue(producerRedis, queues[0], { batchMs: BATCH_MS }).notify(session.id, questionId);

			let step = "before";
			const rooms: Record<"instructor" | "shared" | "presenter", Received[]> = { instructor: [], shared: [], presenter: [] };
			async function listening(room: keyof typeof rooms, replica: Replica, cookie: string, watch: (opened: Watcher) => Promise<{ ok: boolean }>) {
				const opened = await watcher(replica.url, { cookie });
				watchers.push(opened);
				opened.socket.onAny((event: string, payload: Received["payload"]) => rooms[room].push({ step, event, payload }));
				expect(await watch(opened), room).toMatchObject({ ok: true });
			}
			await listening("instructor", left, ada.cookie, (opened) => opened.watch(session.id));
			await listening("shared", right, sam, (opened) => opened.studentWatch());
			await listening("presenter", right, await pairProjector(left.url, ada.cookie, session.id), (opened) => opened.presenterWatch());

			async function until(room: keyof typeof rooms, found: (entry: Received) => boolean, what: string) {
				const deadline = Date.now() + 5000;
				while (!rooms[room].some((entry) => entry.step === step && found(entry))) {
					if (Date.now() > deadline) {
						throw new Error(`the ${room} room got no ${what} at "${step}"; got ${JSON.stringify(rooms[room].map((entry) => [entry.step, entry.event]))}`);
					}
					await new Promise((resolve) => setTimeout(resolve, 20));
				}
			}
			/** Runs a change of the session as `name`, and waits for its state to reach the shared and presenter rooms. */
			async function change(name: string, res: Promise<{ status: number; text: string }>) {
				step = name;
				const answered = await res;
				expect(answered.status, answered.text).toBe(200);
				for (const room of ["shared", "presenter"] as const) {
					await until(room, (entry) => entry.event === "session:state", "session:state");
				}
			}
			/** Waits for the tally of every answer counted so far to reach the instructor and the presenter rooms. */
			async function tallied(questionId: string) {
				const seq = Number(await redis.get(resultsSeqKey(session.id, questionId)));
				const covers = (event: string) => (entry: Received) => entry.event === event && entry.payload.questionId === questionId && entry.payload.version >= seq;
				await until("instructor", covers("session:results"), `session:results of version ${seq}`);
				await until("presenter", covers("session:responseCount"), `session:responseCount of version ${seq}`);
				await quietPeriod(300);
			}
			const sessionPath = `/api/sessions/${session.id}`;
			const put = (path: string, body: object) => http(left).put(`${sessionPath}/${path}`).set("Cookie", ada.cookie).send(body);

			await change("open", put("current-question", { questionId: first.id }));
			step = "answered while hidden";
			await Promise.all([answer(left, sam, first, 1), answer(right, kim, first, 0)]);
			await tallied(first.id);
			await change("shown", put("results-shown", { questionId: first.id, shown: true }));
			await answer(left, sam, first, 2);
			await tallied(first.id);
			await change("hidden again", put("results-shown", { questionId: first.id, shown: false }));
			await answer(right, kim, first, 2);
			await tallied(first.id);
			await change("closed", http(left).post(`${sessionPath}/close-question`).set("Cookie", ada.cookie).send({ questionId: first.id }));
			await retally(first.id);
			await tallied(first.id);
			await change("revealed", put("answer-revealed", { questionId: first.id, revealed: true }));
			await retally(first.id);
			await tallied(first.id);
			await change("second question", put("current-question", { questionId: second.id }));
			await answer(left, sam, second, 0);
			await tallied(second.id);
			await change("ended", http(left).post(`${sessionPath}/end`).set("Cookie", ada.cookie).send({}));
			await quietPeriod(300);

			const { instructor: instructorRoom, shared, presenter } = rooms;
			const of = (received: Received[], event: string) => received.filter((entry) => entry.event === event);
			expect(new Set(presenter.map((entry) => entry.event))).toEqual(new Set(["session:state", "session:responseCount", "session:results"]));
			expect(new Set(shared.map((entry) => entry.event))).toEqual(new Set(["session:state"]));
			expect(of(presenter, "session:state")).toEqual(of(shared, "session:state"));
			expect(of(presenter, "session:state").map((entry) => entry.step)).toEqual(["open", "shown", "hidden again", "closed", "revealed", "second question", "ended"]);

			const tallySteps = ["answered while hidden", "shown", "hidden again", "closed", "revealed", "second question"];
			expect(new Set(of(instructorRoom, "session:results").map((entry) => entry.step))).toEqual(new Set(tallySteps));
			expect(of(instructorRoom, "session:responseCount")).toEqual([]);
			expect(new Set(of(presenter, "session:responseCount").map((entry) => entry.step))).toEqual(new Set(tallySteps));
			for (const { payload } of of(presenter, "session:responseCount")) {
				const results = of(instructorRoom, "session:results").find((entry) => entry.payload.questionId === payload.questionId && entry.payload.version === payload.version);
				expect(results, JSON.stringify(payload)).toBeDefined();
				expect(responseCountUpdateSchema.parse(payload)).toEqual({ sessionId: session.id, questionId: payload.questionId, version: payload.version, responseCount: results?.payload.responseCount });
				expect(Object.keys(payload).sort()).toEqual(["questionId", "responseCount", "sessionId", "version"]);
			}
			expect(new Set(of(presenter, "session:results").map((entry) => entry.step))).toEqual(new Set(["shown", "revealed"]));
			for (const { payload } of of(presenter, "session:results")) {
				expect(payload.questionId).toBe(first.id);
				expect(of(instructorRoom, "session:results").map((entry) => entry.payload)).toContainEqual(payload);
			}
			const everything = JSON.stringify(presenter);
			for (const name of names) {
				expect(everything).not.toContain(name);
			}
		}, LIVE_TEST_MS);
	});

	// Last: it stops the worker the other tests use.
	describe("graceful stop", () => {
		it("closes the BullMQ consumer, then the pool and both Valkey connections; a later job waits for the next worker", async () => {
			const ada = await instructor("Ada");
			const { session, questions: [q] } = await started(ada);
			const sam = await joined(session);
			const onLeft = await instructorWatching(left, ada, session.id);
			expect(worker, String(workerStartError)).toBeDefined();

			await worker?.stop();
			await worker?.stop();

			expect(pool.ended, "pool ended").toBe(true);
			// ioredis reports "end" once the socket has closed, a moment after quit() resolves.
			const ended = async (connection: Redis) => {
				for (let i = 0; i < 50 && connection.status !== "end"; i++) {
					await new Promise((resolve) => setTimeout(resolve, 20));
				}
				return connection.status;
			};
			expect(await ended(workerRedis)).toBe("end");
			expect(await ended(workerConnection)).toBe("end");

			await answer(left, sam, q, 0);
			await quietPeriod(BATCH_MS + 1000);
			expect(onLeft.pushes).toEqual([]);
			const waiting = await queues[0].getJobCounts("delayed", "waiting", "prioritized");
			expect(Object.values(waiting).reduce((sum, n) => sum + n, 0)).toBeGreaterThanOrEqual(1);
		}, LIVE_TEST_MS);
	});

});
