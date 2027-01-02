import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { Redis } from "ioredis";
import { Queue } from "bullmq";
import { collectionResponseSchema, type QuestionEnvelope as Question, type QuestionResultsEnvelope as QuestionResults, RESULTS_KEY_TTL_SECONDS, RESULTS_QUEUE_NAME, type ResultsJob, resultsDoneKey, resultsSeqKey, sessionSchema, type Session } from "@engageed/shared";
import { type McqQuestion, type McqResults } from "@engageed/plugin-mcq";
import { createRealtime } from "../../../api/src/realtime";
import { createParticipantsRouter } from "../../../api/src/routes/participants";
import { createCollectionSessionsRouter, createSessionsRouter } from "../../../api/src/routes/sessions";
import { createLiveSessionStore } from "../../../api/src/services/live-sessions";
import { createParticipantStore } from "../../../api/src/services/participants";
import type { QaStore } from "../../../api/src/services/qa";
import { createPostgres, type Postgres } from "../../../api/src/services/postgres";
import { createRequestRedisConnection } from "../../../api/src/services/redis";
import { createResponseStore } from "../../../api/src/services/responses";
import { createResultsQueue } from "../../../api/src/services/results-queue";
import { createFakeOidc } from "../../../api/tests/support/auth";
import { signIn } from "../../../api/tests/support/collections";
import { http, type LiveSessionSeams, type Replica, startReplica, watcher, type Watcher } from "../../../api/tests/support/live-sessions";
import { PARTICIPANT_COOKIE_NAME, type ParticipantSeams, participantToken } from "../../../api/tests/support/participants";
import { createQuestion, mcqInput } from "../../../api/tests/support/questions";
import { TEST_RESPONSE_LIMITS } from "../../../api/tests/support/responses";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../../api/tests/support/services";
import { valkeyDatabase } from "../../../api/tests/support/processes";
import { valkeyDatabaseOf } from "../../../api/tests/support/valkey-databases";
import { createResultsCounters } from "../../src/results";
import { startWorker } from "../../src/worker";

// ADR-009's known limitation, live: when the Valkey counters are lost while
// `done` survives, `seq` starts again below `done`, and the worker must still
// push new answers rather than skip them as covered. One real API replica
// feeds the real worker through BullMQ on live Postgres and Valkey; skipped
// when either does not answer, unless REQUIRE_TEST_SERVICES=1.
//
// A Valkey database of its own (tests/support/valkey-databases.ts in the
// API), not results.live.spec.ts's: the two files run in
// parallel, and a worker on the other file's database (and Postgres) would
// take this file's jobs and skip them as unknown questions.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

const isolatedRedisUrl = valkeyDatabase(redisUrl, valkeyDatabaseOf(import.meta.filename));

describe.runIf(servicesRequired && !reachable)("results after a counter reset (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const LIVE_TEST_MS = 30_000;
const PUSH_WAIT_MS = 5000;

describe.skipIf(!reachable)("the results worker after the counters were reset", () => {
	const keyPrefix = `engageed:worker-reset:${randomBytes(4).toString("hex")}:`;
	const connections: Redis[] = [];
	const watchers: Watcher[] = [];
	const resultKeys: string[] = [];
	const oidc = createFakeOidc();
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let redis: Redis;
	let replica: Replica;
	let jobs: Queue<ResultsJob>;
	let worker: ReturnType<typeof startWorker> | undefined;
	let pool: Pool;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = new Redis(isolatedRedisUrl);
		redis.on("error", () => undefined);
		connections.push(redis);

		const queueConnection = new Redis(isolatedRedisUrl, { maxRetriesPerRequest: null });
		queueConnection.on("error", () => undefined);
		connections.push(queueConnection);
		jobs = new Queue<ResultsJob>(RESULTS_QUEUE_NAME, { connection: queueConnection });
		const producerRedis = createRequestRedisConnection(isolatedRedisUrl, "worker-reset-producer");
		connections.push(producerRedis);
		const responses = createResponseStore(postgres.db);
		const resultsQueue = createResultsQueue(producerRedis, jobs, { batchMs: 50 });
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
		replica = await startReplica({
			postgres,
			redisUrl: isolatedRedisUrl,
			keyPrefix,
			oidc,
			seams: {
				createLiveSessionStore,
				createCollectionSessionsRouter,
				createSessionsRouter,
				createRealtime,
			} as unknown as LiveSessionSeams,
			connections,
			realtimeRedis: true,
			participants,
			results: { responses, resultsQueue },
		});

		pool = new Pool({ connectionString: database.url });
		pool.on("error", () => undefined);
		const workerRedis = new Redis(isolatedRedisUrl);
		workerRedis.on("error", () => undefined);
		const workerConnection = new Redis(isolatedRedisUrl, { maxRetriesPerRequest: null });
		workerConnection.on("error", () => undefined);
		worker = startWorker({
			connection: workerConnection,
			log: () => undefined,
			results: { pool, redis: workerRedis, concurrency: 2 },
		});
		await worker.ready;
	});

	afterAll(async () => {
		for (const w of watchers.splice(0)) {
			w.close();
		}
		await worker?.stop().catch(() => undefined);
		await replica?.close();
		await jobs?.obliterate({ force: true }).catch(() => undefined);
		await jobs?.close().catch(() => undefined);
		const keys = [...(await redis.keys(`${keyPrefix}*`)), ...resultKeys];
		if (keys.length > 0) {
			await redis.del(...keys);
		}
		await Promise.all(connections.map((connection) => connection.quit().catch(() => undefined)));
		await postgres?.close();
		await database?.drop();
	});

	/** Polls `read` until it returns a value `accept` takes, or fails after `ms`. */
	async function eventually<T>(read: () => T | Promise<T>, accept: (value: T) => boolean, what: string, ms = PUSH_WAIT_MS) {
		const deadline = Date.now() + ms;
		for (;;) {
			const value = await read();
			if (accept(value)) {
				return value;
			}
			if (Date.now() > deadline) {
				throw new Error(`${what} within ${ms}ms; last ${JSON.stringify(value)}`);
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	}

	it("pushes a new answer whose seq starts again below done, then carries on as normal", async () => {
		const ada = await signIn(replica.app, oidc, "Ada");
		const res = await http(replica).post("/api/collections").set("Cookie", ada.cookie).send({ title: "Week 8" }).expect(201);
		const collection = collectionResponseSchema.parse(res.body).collection;
		const q = (await createQuestion(replica.app, ada, collection.id, mcqInput("Which is a vector?", 3))) as Question as McqQuestion;
		const startRes = await http(replica).post(`/api/collections/${collection.id}/sessions`).set("Cookie", ada.cookie).send({});
		expect(startRes.status, startRes.text).toBe(201);
		const session: Session = sessionSchema.parse(startRes.body.session);
		const seqKey = resultsSeqKey(session.id, q.id);
		const doneKey = resultsDoneKey(session.id, q.id);
		resultKeys.push(seqKey, doneKey);
		const current = await http(replica)
			.put(`/api/sessions/${session.id}/current-question`)
			.set("Cookie", ada.cookie)
			.send({ questionId: q.id });
		expect(current.status, current.text).toBe(200);

		const cookies: string[] = [];
		for (const name of ["Sam", "Kim", "Lee", "Max"]) {
			const joined = await http(replica).post("/api/participants").send({ joinCode: session.joinCode, displayName: name });
			expect(joined.status, joined.text).toBe(201);
			cookies.push(`${PARTICIPANT_COOKIE_NAME}=${participantToken(joined)}`);
		}
		const answer = async (cookie: string, index: number) => {
			const sent = await http(replica)
				.put("/api/participants/me/response")
				.set("Cookie", cookie)
				.send({ questionId: q.id, answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [q.content.options[index].id] } });
			expect(sent.status, sent.text).toBe(200);
		};

		const w = await watcher(replica.url, { cookie: ada.cookie });
		watchers.push(w);
		const pushes: QuestionResults[] = [];
		w.socket.on("session:results", (results) => pushes.push(results));
		expect(await w.watch(session.id)).toMatchObject({ ok: true });

		await answer(cookies[0], 0);
		await answer(cookies[1], 1);
		await eventually(() => redis.get(doneKey), (done) => done === "2", "done did not reach 2");
		// The first job's tally may cover both answers while the second job still
		// waits; let it finish, or it could see the reset first and push version 0.
		await eventually(
			async () => Object.values(await jobs.getJobCounts("waiting", "delayed", "active", "prioritized")),
			(counts) => counts.every((count) => count === 0),
			"the queue did not drain",
		);

		// The counters go back: seq is lost while done survives.
		await redis.del(seqKey);
		pushes.length = 0;
		await answer(cookies[2], 2);

		const afterReset = await eventually(
			() => pushes.find((results) => results.responseCount === 3),
			(found) => found !== undefined,
			"no push counted the answer given after the reset",
		);
		expect(afterReset).toMatchObject({ version: 1, responseCount: 3 });
		expect(afterReset?.type === "io.github.m-messer.engageed.mcq" && (afterReset as McqResults).options.map((option) => option.count)).toEqual([1, 1, 1]);
		await eventually(() => redis.get(doneKey), (done) => done === "1", "done was not set down to the new seq");

		// With done back in step, the next answer takes the normal path.
		await answer(cookies[3], 0);
		const next = await eventually(
			() => pushes.find((results) => results.version === 2),
			(found) => found !== undefined,
			"no push for the answer after that",
		);
		expect(next).toMatchObject({ version: 2, responseCount: 4 });
		expect(await redis.get(doneKey)).toBe("2");
	}, LIVE_TEST_MS);

	describe("createResultsCounters().resetDone on Valkey", () => {
		const keys = () => {
			const sessionId = randomUUID();
			const questionId = randomUUID();
			resultKeys.push(resultsSeqKey(sessionId, questionId), resultsDoneKey(sessionId, questionId));
			return { sessionId, questionId, seq: resultsSeqKey(sessionId, questionId), done: resultsDoneKey(sessionId, questionId) };
		};

		it("sets done down to the version while seq is below done, with the counters' TTL", async () => {
			const k = keys();
			await redis.set(k.done, "50");
			await redis.set(k.seq, "3");

			await createResultsCounters(redis).resetDone(k.sessionId, k.questionId, 3);

			expect(await redis.get(k.done)).toBe("3");
			const ttl = await redis.ttl(k.done);
			expect(ttl).toBeGreaterThan(RESULTS_KEY_TTL_SECONDS - 60);
			expect(ttl).toBeLessThanOrEqual(RESULTS_KEY_TTL_SECONDS);
		});

		it("takes the max once another job has already reset done", async () => {
			const k = keys();
			await redis.set(k.done, "3");
			await redis.set(k.seq, "3");

			await createResultsCounters(redis).resetDone(k.sessionId, k.questionId, 2);

			expect(await redis.get(k.done)).toBe("3");
		});
	});
});
