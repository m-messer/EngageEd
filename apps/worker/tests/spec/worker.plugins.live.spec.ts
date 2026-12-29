import { AsyncResource } from "node:async_hooks";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { schema, users } from "@engageed/db";
import { SHORT_TYPE } from "@engageed/plugin-sdk/testing";
import { type EvaluateJob, resultsDoneKey, resultsSeqKey } from "@engageed/shared";
import {
	hostOver,
	idsIn,
	InstalledPlugins,
	pluginArchive,
	type TestArchive,
	type TestHost,
	TICK,
	TOCK,
} from "../../../../packages/plugin-host/tests/support/plugins";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../../api/tests/support/services";
import { startWorker, type Worker } from "../../src/worker";
import { type PinnedQuestion, seedPinnedQuestion } from "../support/pinned";

// F15, slice servers, criterion S2 (ADR-016): startWorker runs each job on
// the plugins that are newest when it starts, until it ends, and lets both
// processors catch up. The jobs are the real processors' over live Postgres
// and Valkey; only BullMQ is left out, so that a test decides when one runs.
// They are held at their first query, where the plugins are swapped.
//
// Skipped when Postgres or Valkey does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

const BEFORE = [SHORT_TYPE, TICK];
const AFTER = [SHORT_TYPE, TICK, TOCK];

describe.runIf(servicesRequired && !reachable)("the worker's jobs and the plugins (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

describe.skipIf(!reachable)("the worker's jobs and the plugins", () => {
	let database: { url: string; drop: () => Promise<void> };
	let tick: TestArchive;
	let tock: TestArchive;
	let installed: InstalledPlugins;
	let host: TestHost["host"];
	let pool: Pool;
	let redis: Redis;
	let worker: Worker;
	let runResultsJob: (data: unknown) => Promise<void>;
	let runEvaluateJob: (data: unknown) => Promise<void>;
	/** Runs inside the job that is about to send its first query, once it is set. */
	let atFirstQuery: (() => Promise<void>) | undefined;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		tick = await pluginArchive(TICK, { envName: "TICK" });
		tock = await pluginArchive(TOCK, { envName: "TOCK" });
	});

	afterAll(async () => {
		await database?.drop();
	});

	beforeEach(async () => {
		installed = new InstalledPlugins([tick]);
		({ host } = hostOver(installed));
		await host.refresh();
		atFirstQuery = undefined;
		pool = new Pool({ connectionString: database.url });
		pool.on("error", () => undefined);
		const sendQuery = pool.query.bind(pool) as (...query: unknown[]) => Promise<unknown>;
		pool.query = (async (...query: unknown[]) => {
			const hold = atFirstQuery;
			atFirstQuery = undefined;
			await hold?.();
			return sendQuery(...query);
		}) as unknown as typeof pool.query;
		redis = new Redis(redisUrl);
		const idle = { waitUntilReady: async () => undefined, close: async () => undefined };
		worker = startWorker({
			connection: new Redis(redisUrl),
			log: () => undefined,
			registry: host.registry,
			pluginHost: host,
			results: { pool, redis, concurrency: 1 },
			createConsumer: ({ process }) => {
				runResultsJob = process;
				return idle;
			},
			evaluate: { concurrency: 1, facade: host.facade(({ checkers }) => checkers) },
			createEvaluateConsumer: ({ process }) => {
				runEvaluateJob = (data) => process(data, { finalAttempt: true });
				return idle;
			},
			createTallyQueue: () => ({ add: async () => undefined, close: async () => undefined }),
		});
		await worker.ready;
	});

	afterEach(async () => {
		await worker.stop();
	});

	async function seed(type: string): Promise<{ question: PinnedQuestion; job: EvaluateJob }> {
		const setup = new Pool({ connectionString: database.url });
		try {
			const db = drizzle(setup, { schema });
			await db.delete(users);
			const question = await seedPinnedQuestion(db, { type, contentVersion: 1, content: {}, answers: [{ type }] });
			await redis.set(resultsSeqKey(question.sessionId, question.questionId), "1", "EX", 60);
			const { sessionId, questionId, responseIds } = question;
			return { question, job: { sessionId, questionId, responseId: responseIds[0], revision: 1 } };
		} finally {
			await setup.end();
		}
	}

	async function swap(): Promise<void> {
		installed.set(tick, tock);
		await host.refresh();
	}

	describe.each([
		["a results job", ({ question: { sessionId, questionId } }: Awaited<ReturnType<typeof seed>>) => runResultsJob({ sessionId, questionId, seq: 1 })],
		["an answer check", ({ job }: Awaited<ReturnType<typeof seed>>) => runEvaluateJob(job)],
	])("%s", (_kind, run) => {
		it("ends on the plugins it started with, and what it leaves behind sees the newest", async () => {
			const seeded = await seed(TICK);
			const seen: string[][] = [];
			let leftBehind = (): string[] => [];
			atFirstQuery = async () => {
				leftBehind = AsyncResource.bind(() => idsIn(host));
				seen.push(idsIn(host));
				await swap();
				seen.push(idsIn(host));
			};

			await run(seeded);

			expect(seen).toEqual([BEFORE, BEFORE]);
			expect(idsIn(host)).toEqual(AFTER);
			expect(leftBehind()).toEqual(AFTER);
		});

		it("lets go of its plugins when it fails, too", async () => {
			const seeded = await seed(TICK);
			let leftBehind = (): string[] => [];
			let seen: string[] = [];
			atFirstQuery = async () => {
				leftBehind = AsyncResource.bind(() => idsIn(host));
				await swap();
				seen = idsIn(host);
				throw new Error("The query failed.");
			};

			await expect(run(seeded)).rejects.toThrow();

			expect(seen).toEqual(BEFORE);
			expect(leftBehind()).toEqual(AFTER);
		});

		it("catches up when it lacks its question's plugin", async () => {
			const seeded = await seed(TOCK);
			installed.set(tick, tock);

			await run(seeded);

			expect(idsIn(host)).toEqual(AFTER);
		});
	});

	it("tallies and marks done a question whose type arrived while its job waited", async () => {
		const { question } = await seed(TOCK);
		installed.set(tick, tock);
		const { sessionId, questionId } = question;

		await runResultsJob({ sessionId, questionId, seq: 1 });

		expect(await redis.get(resultsDoneKey(sessionId, questionId))).toBe("1");
	});
});
