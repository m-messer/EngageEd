import { randomUUID } from "node:crypto";
import { Queue } from "bullmq";
import { eq } from "drizzle-orm";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { responses } from "@engageed/db";
import {
	PLUGINS_CHANGED_CHANNEL,
	type QuestionResultsEnvelope,
	RESULTS_QUEUE_NAME,
	resultsDoneKey,
	type ResultsJob,
	UNKNOWN_QUESTION_TYPE,
} from "@engageed/shared";
import { createPostgres, type Postgres } from "../../../../api/src/services/postgres";
import { createResultsQueue } from "../../../../api/src/services/results-queue";
import {
	closeAndReveal,
	createdOnceKnown,
	createQuestion,
	currentQuestion,
	expectJsonError,
	join,
	newCollection,
	openQuestion,
	readResults,
	sendAnswer,
	startSession,
} from "../../../../api/tests/support/classroom";
import type { SignedInInstructor } from "../../../../api/tests/support/collections";
import { watcher } from "../../../../api/tests/support/live-sessions";
import { archiveOf, manifestOf, newPublisher, trustedKeysText } from "../../../../api/tests/support/plugin-archives";
import { writePluginRows } from "../../../../api/tests/support/plugin-rows";
import {
	type ApiProcess,
	type AppProcess,
	pluginStore,
	PROMPTLY,
	signInDirectly,
	startApi,
	startApp,
	START_TIMEOUT_MS,
	stuckPostgres,
	subscribers,
	untilListening,
	valkeyDatabase,
	watchCommands,
	WITHIN_A_CHECK,
} from "../../../../api/tests/support/processes";
import { valkeyDatabaseOf } from "../../../../api/tests/support/valkey-databases";
import { rating, ratingArchive, ratingCounts, ratingInput, RATING_OFF_THE_SCALE, RATING_TYPE } from "../../../../api/tests/support/rating";
import {
	closedPort,
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../../../api/tests/support/services";
import { seedPinnedQuestion } from "../../support/pinned";

// F15, slice servers: the running worker uses the plugins installed while it
// runs (ADR-016), criteria S1, S3 and S5, against live Postgres and Valkey.
// S1 needs every process at once: two API replicas and a worker, each started
// from its src/index.ts, so nothing here stands in for how an app is wired.
//
// Creates and drops throwaway databases, and keeps to a logical database of
// Valkey of its own; skipped when either service does not answer, unless
// REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const VALKEY_DATABASE = valkeyDatabaseOf(import.meta.filename);
const redisUrl = valkeyDatabase(resolveTestRedisUrl(), VALKEY_DATABASE);
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

const TICK = "org.example.tick";
const TOCK = "org.example.tock";
const TACK = "org.example.tack";
const TECK = "org.example.teck";
const CHECKER_URL = "http://checker-tick.example:8080";
const publisher = newPublisher("example-2026", "org.example");
/** Not trusted. */
const stranger = newPublisher("stranger-2026", "org.example");

/** An option of a multiple-choice question, as it is stored. */
const option = (correct: boolean) => ({ id: randomUUID(), text: correct ? "Yes" : "No", correct });

describe.runIf(servicesRequired && !reachable)("installing a plugin while everything runs (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

describe.skipIf(!reachable)("installing a plugin while everything runs", { timeout: 120_000 }, () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let redis: Redis;
	let started: AppProcess[] = [];

	/** What every process of the deployment is given. */
	const environment = (): Record<string, string> => ({
		DATABASE_URL: database.url,
		REDIS_URL: redisUrl,
		PLUGIN_TRUSTED_KEYS: trustedKeysText([publisher]),
		CHECKER_TICK_URL: CHECKER_URL,
		RESULTS_BATCH_MS: "50",
	});

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = new Redis(redisUrl);
	});

	afterAll(async () => {
		await Promise.all(started.map((process) => process.kill()));
		// Only this spec uses this logical database, so what is in it is what its queues left.
		await redis?.flushdb();
		redis?.disconnect();
		await postgres?.close();
		await database?.drop();
	});

	describe("with two API replicas and a worker", () => {
		let first: ApiProcess;
		let second: ApiProcess;
		let worker: AppProcess;
		let ada: SignedInInstructor;

		beforeAll(async () => {
			[first, second] = await Promise.all([startApi(environment()), startApi(environment())]);
			worker = startApp("worker", environment());
			started.push(first, second, worker);
			await Promise.all([untilListening(first), untilListening(second), worker.untilPrinted("Worker ready")]);
			ada = await signInDirectly(postgres, redis, "Ada");
		}, 2 * START_TIMEOUT_MS);

		it("S1: a question of the new type is created, opened, answered, tallied and revealed, with nothing restarted", async () => {
			const archive = await ratingArchive(publisher);
			const collectionId = await newCollection(first.url, ada);
			for (const { url } of [first, second]) {
				expectJsonError(await createQuestion(url, ada, collectionId, ratingInput()), 400, UNKNOWN_QUESTION_TYPE);
			}

			const installed = await pluginStore(postgres, publisher, redis).install(archive);
			expect(installed).toMatchObject({ id: RATING_TYPE, outcome: "installed", announcement: "sent" });

			const question = await createdOnceKnown(first.url, ada, collectionId, ratingInput(), PROMPTLY);
			await createdOnceKnown(second.url, ada, collectionId, ratingInput("And now?"), PROMPTLY);
			expect(question).toMatchObject({ type: RATING_TYPE, content: ratingInput().content });

			const session = await startSession(second.url, ada, collectionId);
			const instructor = await watcher(second.url, { cookie: ada.cookie });
			try {
				const pushed: QuestionResultsEnvelope[] = [];
				instructor.socket.on("session:results", (results: QuestionResultsEnvelope) => pushed.push(results));
				expect(await instructor.watch(session.id)).toMatchObject({ ok: true });
				const sam = await join(first.url, session, "Sam");
				const kim = await join(second.url, session, "Kim");

				const opened = await openQuestion(first.url, ada, session.id, question.id);
				expect(opened.status, opened.text).toBe(200);
				const shown = await currentQuestion(second.url, sam);
				expect(shown.status, shown.text).toBe(200);
				expect(shown.body).toMatchObject({
					question: { id: question.id, type: RATING_TYPE, content: ratingInput().content },
					phase: "open",
					answer: null,
					feedback: null,
				});

				expectJsonError(await sendAnswer(first.url, sam, question.id, rating(5)), 400, RATING_OFF_THE_SCALE);
				for (const [url, student, value] of [
					[first.url, sam, 4],
					[second.url, kim, 1],
				] as const) {
					const sent = await sendAnswer(url, student, question.id, rating(value));
					expect(sent.status, sent.text).toBe(200);
					expect(sent.body.answer).toEqual(rating(value));
				}

				const tally = { type: RATING_TYPE, responseCount: 2, values: ratingCounts(0, 1, 0, 0, 1), mean: 2.5 };
				// The worker's own tally, through Valkey to the replica the instructor watches.
				await expect.poll(() => pushed.at(-1), PROMPTLY).toMatchObject({ sessionId: session.id, questionId: question.id, ...tally });
				for (const { url } of [first, second]) {
					const read = await readResults(url, ada, session.id, question.id);
					expect(read.status, read.text).toBe(200);
					expect(read.body.results).toMatchObject(tally);
				}

				await closeAndReveal(second.url, ada, session.id, question.id);
				const revealed = await currentQuestion(first.url, sam);
				expect(revealed.status, revealed.text).toBe(200);
				expect(revealed.body).toMatchObject({
					phase: "closed",
					answer: rating(4),
					feedback: { type: RATING_TYPE, verdict: "ungraded" },
				});
			} finally {
				instructor.close();
			}
			for (const process of [first, second, worker]) {
				expect(process.isRunning(), process.output()).toBe(true);
			}
		});

		it("checks an installed type's answers with the settings the worker was started with", async () => {
			const { bytes } = await archiveOf(
				{
					manifest: manifestOf(TICK),
					envName: "TICK",
					createChecker: "return { check: async () => ({ correct: true, canonical: String(options.URL) }), equivalent: async () => true };",
				},
				publisher,
			);
			await pluginStore(postgres, publisher, redis).install(bytes);
			const collectionId = await newCollection(first.url, ada);
			const question = await createdOnceKnown(first.url, ada, collectionId, { type: TICK, prompt: "Tick?", content: {} }, PROMPTLY);
			const session = await startSession(first.url, ada, collectionId);
			const sam = await join(first.url, session, "Sam");
			const opened = await openQuestion(first.url, ada, session.id, question.id);
			expect(opened.status, opened.text).toBe(200);

			const sent = await sendAnswer(first.url, sam, question.id, { type: TICK });

			expect(sent.status, sent.text).toBe(200);
			await expect
				.poll(async () => {
					const [row] = await postgres.db
						.select({ evaluation: responses.evaluation })
						.from(responses)
						.where(eq(responses.sessionId, session.id));
					return row.evaluation;
				}, PROMPTLY)
				.toMatchObject({ status: "evaluated", correct: true, canonical: CHECKER_URL });
		});

		it("S3: the worker finds a change nobody announced at its next periodic check", async () => {
			// One that cannot be used, as the worker says so when it reads it.
			const archive = await archiveOf({ manifest: manifestOf(TOCK), server: "export default 1;" }, publisher);

			await writePluginRows(postgres.db, { id: TOCK, archive });

			await expect.poll(() => worker.output(), WITHIN_A_CHECK).toContain(TOCK);
		});

		it("stops watching, then closes its connection, and ends when it is told to stop", async () => {
			const before = await subscribers(redis, VALKEY_DATABASE);
			const watched = await watchCommands(redisUrl);
			try {
				expect(await worker.terminate()).toEqual({ status: 0, signal: null });

				const unsubscribed = () =>
					watched.commands.filter(
						({ database, words }) =>
							database === String(VALKEY_DATABASE) && words[0].toLowerCase() === "unsubscribe" && words.includes(PLUGINS_CHANGED_CHANNEL),
					);
				await expect.poll(() => unsubscribed().length, PROMPTLY).toBe(1);
				await expect.poll(async () => (await subscribers(redis, VALKEY_DATABASE)).length, PROMPTLY).toBe(before.length - 1);
			} finally {
				watched.stop();
			}
		});
	});

	describe("S5: starting", () => {
		it("the worker leaves out installed plugins that do not load, and tallies the others' questions", async () => {
			const own = await createMigratedTestDatabase(resolved.url ?? "");
			const ownPostgres = createPostgres(own.url);
			const resultsJobs = new Queue<ResultsJob>(RESULTS_QUEUE_NAME, { connection: redis });
			let worker: AppProcess | undefined;
			try {
				const throwing = await archiveOf({ manifest: manifestOf(TOCK), server: 'throw new Error("hunter2");' }, publisher);
				await writePluginRows(ownPostgres.db, { id: TOCK, archive: throwing });
				await writePluginRows(ownPostgres.db, { id: TACK, archive: await archiveOf({ manifest: manifestOf(TACK) }, stranger) });
				const endless = await archiveOf(
					{ manifest: manifestOf(TECK), server: "setInterval(() => undefined, 1000); await new Promise(() => undefined);" },
					publisher,
				);
				await writePluginRows(ownPostgres.db, { id: TECK, archive: endless });
				await writePluginRows(ownPostgres.db, { id: TICK, archive: await archiveOf({ manifest: manifestOf(TICK) }, publisher) });

				worker = startApp("worker", { ...environment(), DATABASE_URL: own.url });
				started.push(worker);
				await worker.untilPrinted("Worker ready");

				for (const id of [TOCK, TACK, TECK]) {
					expect(worker.output()).toContain(id);
				}
				expect(worker.output()).not.toContain("hunter2");
				expect(worker.output()).not.toContain(publisher.trustedKey.publicKey);
				const queue = createResultsQueue(redis, resultsJobs, { batchMs: 0 });
				const mcq = { type: "io.github.m-messer.engageed.mcq", contentVersion: 1, content: { options: [option(true), option(false)] }, answers: [] };
				for (const question of [{ type: TICK, contentVersion: 1, content: {}, answers: [{ type: TICK }] }, mcq]) {
					const { sessionId, questionId } = await seedPinnedQuestion(ownPostgres.db, question);
					await queue.notify(sessionId, questionId);
					await expect.poll(() => redis.get(resultsDoneKey(sessionId, questionId)), PROMPTLY).toBe("1");
				}
			} finally {
				await worker?.kill();
				await resultsJobs.close();
				await ownPostgres.close();
				await own.drop();
			}
		});

		it("the worker starts with Postgres down, as it always has", async () => {
			const worker = startApp("worker", { ...environment(), DATABASE_URL: `postgres://engageed:engageed@127.0.0.1:${await closedPort()}/engageed` });
			started.push(worker);

			await worker.untilPrinted("Worker ready");

			await worker.kill();
		});

		it("the worker waits for Valkey, and stops when it is told to, as it always has", async () => {
			const worker = startApp("worker", { ...environment(), REDIS_URL: `redis://127.0.0.1:${await closedPort()}` });
			started.push(worker);
			await worker.untilPrinted("ECONNREFUSED");

			expect(worker.output()).not.toContain("Worker ready");
			expect(await worker.terminate()).toEqual({ status: 0, signal: null });
		});

		it("the worker asks a Postgres that stops answering for the plugins, and starts without them", async () => {
			const stuck = await Promise.all([stuckPostgres("on_connecting"), stuckPostgres("on_querying")]);
			try {
				await Promise.all(
					stuck.map(async (server) => {
						const worker = startApp("worker", { ...environment(), DATABASE_URL: server.url });
						started.push(worker);
						await worker.untilPrinted("Worker ready", 100_000);
						expect(server.connections()).toBeGreaterThan(0);
						await worker.kill();
					}),
				);
			} finally {
				await Promise.all(stuck.map((server) => server.close()));
			}
		});

		it("the worker ends when it is told to stop while it waits for such a Postgres", async () => {
			const stuck = await stuckPostgres("on_querying");
			try {
				const worker = startApp("worker", { ...environment(), DATABASE_URL: stuck.url });
				started.push(worker);
				await expect.poll(() => stuck.connections(), { timeout: START_TIMEOUT_MS, interval: 50 }).toBeGreaterThan(0);

				expect(await worker.terminate()).toEqual({ status: 0, signal: null });
			} finally {
				await stuck.close();
			}
		});
	});
});
