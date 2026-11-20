import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Redis } from "ioredis";
import { RESULTS_KEY_TTL_SECONDS, resultsSeqKey } from "@engageed/shared";
import { DependencyUnavailableError } from "../../../src/services/errors";
import { createResultsQueue, RESULTS_JOB_NAME } from "../../../src/services/results-queue";

/** A failed tally is retried, so the last answer of a burst is not left uncounted by a passing outage. */
const RETRIES = { attempts: 5, backoff: { type: "exponential", delay: 500 } };
import { createRecordingJobQueue } from "../../support/responses";

/** The commands the producer sends, against an in-memory map; `failing` makes every command reject. */
function fakeRedis() {
	const values = new Map<string, number>();
	const ttls = new Map<string, number>();
	const state = { failing: undefined as Error | undefined, values, ttls };
	const client = {
		multi() {
			const ops: (() => [Error | null, unknown])[] = [];
			const chain = {
				incr(key: string) {
					ops.push(() => {
						values.set(key, (values.get(key) ?? 0) + 1);
						return [null, values.get(key)];
					});
					return chain;
				},
				expire(key: string, seconds: number) {
					ops.push(() => {
						ttls.set(key, seconds);
						return [null, 1];
					});
					return chain;
				},
				async exec() {
					if (state.failing) {
						throw state.failing;
					}
					return ops.map((op) => op());
				},
			};
			return chain;
		},
		async get(key: string) {
			if (state.failing) {
				throw state.failing;
			}
			const value = values.get(key);
			return value === undefined ? null : String(value);
		},
	};
	return { redis: client as unknown as Redis, state };
}

describe("createResultsQueue", () => {
	const sessionId = randomUUID();
	const questionId = randomUUID();

	it("counts each notify in the question's seq key, with the counters' TTL, and queues a job carrying the new seq after batchMs, retried with backoff", async () => {
		const { redis, state } = fakeRedis();
		const jobs = createRecordingJobQueue();
		const queue = createResultsQueue(redis, jobs, { batchMs: 250 });

		await queue.notify(sessionId, questionId);
		await queue.notify(sessionId, questionId);

		const key = resultsSeqKey(sessionId, questionId);
		expect(state.values.get(key)).toBe(2);
		expect(state.ttls.get(key)).toBe(RESULTS_KEY_TTL_SECONDS);
		expect(jobs.jobs).toEqual([1, 2].map((seq) => ({
			name: RESULTS_JOB_NAME,
			data: { sessionId, questionId, seq },
			options: { delay: 250, ...RETRIES },
		})));
	});

	it("reads the version from the seq key, 0 when it does not exist", async () => {
		const { redis } = fakeRedis();
		const queue = createResultsQueue(redis, createRecordingJobQueue());

		expect(await queue.version(sessionId, questionId)).toBe(0);
		await queue.notify(sessionId, questionId);
		expect(await queue.version(sessionId, questionId)).toBe(1);
	});

	it("rejects with DependencyUnavailableError and queues nothing when Valkey fails", async () => {
		const { redis, state } = fakeRedis();
		state.failing = new Error("Command timed out");
		const jobs = createRecordingJobQueue();
		const queue = createResultsQueue(redis, jobs);

		await expect(queue.notify(sessionId, questionId)).rejects.toBeInstanceOf(DependencyUnavailableError);
		await expect(queue.version(sessionId, questionId)).rejects.toBeInstanceOf(DependencyUnavailableError);
		expect(jobs.jobs).toEqual([]);
	});

	it("rejects with DependencyUnavailableError when a command in the transaction fails", async () => {
		const { redis } = fakeRedis();
		const failing = {
			...redis,
			multi: () => ({ incr: () => failing.chain, expire: () => failing.chain, exec: async () => [[new Error("WRONGTYPE"), null], [null, 1]] }),
			chain: undefined as unknown,
		};
		failing.chain = failing.multi();
		const jobs = createRecordingJobQueue();

		await expect(createResultsQueue(failing as unknown as Redis, jobs).notify(sessionId, questionId)).rejects.toBeInstanceOf(
			DependencyUnavailableError,
		);
		expect(jobs.jobs).toEqual([]);
	});

	it("rejects with DependencyUnavailableError when the job cannot be added", async () => {
		const { redis } = fakeRedis();
		const jobs = createRecordingJobQueue();
		jobs.failing = new Error("Connection is closed.");

		await expect(createResultsQueue(redis, jobs).notify(sessionId, questionId)).rejects.toBeInstanceOf(DependencyUnavailableError);
	});

	it("rejects with DependencyUnavailableError when adding the job does not settle in time", async () => {
		const { redis } = fakeRedis();
		// BullMQ waits for ever for a connection that never became ready.
		const hanging = { add: () => new Promise<never>(() => undefined) };

		const started = Date.now();
		await expect(createResultsQueue(redis, hanging, { addTimeoutMs: 20 }).notify(sessionId, questionId)).rejects.toBeInstanceOf(
			DependencyUnavailableError,
		);
		expect(Date.now() - started).toBeLessThan(1000);
	});

	it("uses a short default delay when none is given", async () => {
		const { redis } = fakeRedis();
		const jobs = createRecordingJobQueue();

		await createResultsQueue(redis, jobs).notify(sessionId, questionId);

		expect(jobs.jobs[0].options).toEqual({ delay: 150, ...RETRIES });
	});
});
