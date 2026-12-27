import { randomUUID } from "node:crypto";
import { type Job, Queue, QueueEvents } from "bullmq";
import { eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CheckerUnavailableError, createCheckerFacade } from "@engageed/checkers";
import { responses, schema, users } from "@engageed/db";
import { checkersFor, createServerRegistry, type ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import { SHORT_CHECKED_TYPE, shortCheckedPlugin } from "@engageed/plugin-sdk/testing";
import { EVALUATE_QUEUE_NAME, RESULTS_QUEUE_NAME, resultsSeqKey } from "@engageed/shared";
import { valkeyDatabase } from "../../../api/tests/support/processes";
import { valkeyDatabaseOf } from "../../../api/tests/support/valkey-databases";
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

// F15 (ADR-016): a plugin whose code fails on every attempt, over the real
// BullMQ consumers. The job is given up on after its attempts, and nothing a
// plugin or the database said of an answer reaches the log or the job kept
// in Valkey.
//
// Keeps to a throwaway database and a logical database of Valkey of its own;
// skipped when either service does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = valkeyDatabase(resolveTestRedisUrl(), valkeyDatabaseOf(import.meta.filename));
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

const SECRET = "hunter2";
const ATTEMPTS = 3;

type Step = "summarise" | "toCheckRequest" | "check" | "canonical";
let failing: Step | undefined;
let checks = 0;

function failAt(step: Step, error: Error): void {
	if (failing === step) {
		throw error;
	}
}

const { shared } = shortCheckedPlugin;
const checked = shortCheckedPlugin.checked as NonNullable<typeof shortCheckedPlugin.checked>;
const plugin = {
	...shortCheckedPlugin,
	shared: {
		...shared,
		summarise: (...given: Parameters<typeof shared.summarise>) => {
			failAt("summarise", new Error(SECRET));
			return shared.summarise(...given);
		},
	},
	checked: {
		...checked,
		toCheckRequest: (...given: Parameters<typeof checked.toCheckRequest>) => {
			failAt("toCheckRequest", new Error(SECRET));
			return checked.toCheckRequest(...given);
		},
		createChecker: () => ({
			check: async () => {
				checks += 1;
				failAt("check", new CheckerUnavailableError(SECRET));
				// Postgres refuses the character, and the failed query names its values.
				return { correct: true, canonical: failing === "canonical" ? `${SECRET}\u0000` : SECRET };
			},
			equivalent: async () => true,
		}),
	},
} as unknown as ServerQuestionPlugin;

describe.runIf(servicesRequired && !reachable)("jobs whose plugin fails (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

describe.skipIf(!reachable)("jobs whose plugin fails", () => {
	let database: { url: string; drop: () => Promise<void> };
	let setupPool: Pool;
	let db: NodePgDatabase<typeof schema>;
	let redis: Redis;
	let queues: Queue[];
	let events: QueueEvents[];
	let worker: Worker;
	let logged: string[];
	let seeded: PinnedQuestion;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		setupPool = new Pool({ connectionString: database.url });
		db = drizzle(setupPool, { schema });
		redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
	});

	afterAll(async () => {
		// Only this spec uses this logical database.
		await redis?.flushdb();
		redis?.disconnect();
		await setupPool?.end();
		await database?.drop();
	});

	beforeEach(async () => {
		failing = undefined;
		checks = 0;
		logged = [];
		await redis.flushdb();
		await db.delete(users);
		seeded = await seedPinnedQuestion(db, {
			type: SHORT_CHECKED_TYPE,
			contentVersion: 2,
			content: { answers: ["Paris"] },
			answers: [{ type: SHORT_CHECKED_TYPE, text: SECRET }],
		});
		await redis.set(resultsSeqKey(seeded.sessionId, seeded.questionId), "1", "EX", 60);
		queues = [RESULTS_QUEUE_NAME, EVALUATE_QUEUE_NAME].map((name) => new Queue(name, { connection: redis }));
		events = queues.map(({ name }) => new QueueEvents(name, { connection: redis.duplicate() }));
		await Promise.all(events.map((queueEvents) => queueEvents.waitUntilReady()));
		const registry = createServerRegistry([plugin]);
		worker = startWorker({
			connection: new Redis(redisUrl, { maxRetriesPerRequest: null }),
			log: (message) => logged.push(message),
			registry,
			results: { pool: new Pool({ connectionString: database.url }), redis: new Redis(redisUrl), concurrency: 1 },
			evaluate: { concurrency: 1, facade: createCheckerFacade({ checkers: checkersFor(registry, {}, "check"), timeoutMs: 1000 }) },
		});
		await worker.ready;
	});

	afterEach(async () => {
		await worker.stop();
		await Promise.all([...queues, ...events].map((each) => each.close()));
	});

	/** Runs a job as the API queues it, but retried at once, and gives it as Valkey keeps it once it has ended. */
	async function runToItsEnd(kind: "results" | "evaluate"): Promise<Job> {
		const index = kind === "results" ? 0 : 1;
		const { sessionId, questionId, responseIds } = seeded;
		const data = kind === "results" ? { sessionId, questionId, seq: 1 } : { sessionId, questionId, responseId: responseIds[0], revision: 1 };
		const job = await queues[index].add(kind, data, { jobId: randomUUID(), attempts: ATTEMPTS });
		await job.waitUntilFinished(events[index], 20_000).catch(() => undefined);
		const kept = await queues[index].getJob(job.id ?? "");
		expect(kept).toBeDefined();
		return kept as Job;
	}

	async function storedEvaluation(): Promise<unknown> {
		const [row] = await db.select({ evaluation: responses.evaluation }).from(responses).where(eq(responses.id, seeded.responseIds[0]));
		return row.evaluation;
	}

	function expectNoSecret(job: Job): void {
		expect(job.failedReason).toBeTruthy();
		expect(JSON.stringify([job.failedReason, job.stacktrace, logged])).not.toContain(SECRET);
	}

	it("gives up on a tally whose summariser throws after its attempts, naming only the plugin", async () => {
		failing = "summarise";

		const job = await runToItsEnd("results");

		expect(await job.getState()).toBe("failed");
		expect(job.attemptsMade).toBe(ATTEMPTS);
		expect(job.failedReason).toContain(SHORT_CHECKED_TYPE);
		expect(logged.join("\n")).toContain(SHORT_CHECKED_TYPE);
		expectNoSecret(job);
	});

	it.each<[string, Step]>([
		["the plugin cannot say what to check", "toCheckRequest"],
		["the plugin's checker is unavailable, in words of its own", "check"],
	])("stores an answer as could not check at the last attempt when %s", async (_what, step) => {
		failing = step;

		const job = await runToItsEnd("evaluate");

		expect(await job.getState()).toBe("completed");
		expect(job.attemptsMade).toBe(ATTEMPTS);
		expect(await storedEvaluation()).toEqual({ status: "failed", reason: "unavailable" });
		expectNoSecret(job);
	});

	it("keeps the values of a query that failed out of the log and the job", async () => {
		failing = "canonical";

		const job = await runToItsEnd("evaluate");

		expect(await job.getState()).toBe("failed");
		expect(checks).toBe(ATTEMPTS);
		expect(job.failedReason).toContain("22P05");
		expectNoSecret(job);
	});
});
