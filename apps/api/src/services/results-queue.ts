import type { Redis } from "ioredis";
import { RESULTS_KEY_TTL_SECONDS, type ResultsJob, resultsSeqKey } from "@engageed/shared";
import { DependencyUnavailableError } from "./errors";

/** The name of every results job; the worker reads the job's data, not its name. */
export const RESULTS_JOB_NAME = "tally";

/** RESULTS_BATCH_MS's default: how long a job waits, so a burst of answers is tallied a few times rather than once each. */
export const DEFAULT_RESULTS_BATCH_MS = 150;

/**
 * How long adding a job may take. BullMQ waits for its connection to become
 * ready for as long as that takes, which would hold the request open.
 */
export const DEFAULT_ADD_TIMEOUT_MS = 2000;

/** The part of a BullMQ Queue (on RESULTS_QUEUE_NAME) the producer uses. */
export type ResultsJobQueue = {
	add(name: string, data: ResultsJob, options?: { delay?: number }): Promise<unknown>;
};

/**
 * The API's side of live results (ADR-009). `notify` runs after an answer's
 * transaction has committed; `version` is read before the answers are, so the
 * tally covers at least every answer up to it.
 */
export type ResultsQueue = {
	/**
	 * Increments the question's `seq` counter and queues a job carrying the
	 * new value. Rejects with `DependencyUnavailableError` when Valkey or the
	 * queue fails; the answer is already stored, and sending it again is safe.
	 */
	notify(sessionId: string, questionId: string): Promise<void>;
	/** The question's `seq` counter, 0 when no answer has been counted. Rejects like `notify`. */
	version(sessionId: string, questionId: string): Promise<number>;
};

/**
 * `redis` should be a `createRequestRedisConnection`, so an outage fails the
 * request quickly. `queue` is a BullMQ Queue on RESULTS_QUEUE_NAME.
 */
export function createResultsQueue(
	redis: Redis,
	queue: ResultsJobQueue,
	{ batchMs = DEFAULT_RESULTS_BATCH_MS, addTimeoutMs = DEFAULT_ADD_TIMEOUT_MS }: { batchMs?: number; addTimeoutMs?: number } = {},
): ResultsQueue {
	/** `queue.add`, or a rejection after `addTimeoutMs`. A late add still lands, and a second tally is harmless. */
	async function add(job: ResultsJob): Promise<void> {
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(`adding the job took over ${addTimeoutMs}ms`)), addTimeoutMs);
		});
		try {
			await Promise.race([queue.add(RESULTS_JOB_NAME, job, { delay: batchMs }), timeout]);
		} finally {
			clearTimeout(timer);
		}
	}

	async function increment(key: string): Promise<number> {
		// One transaction, so the counter never outlives its TTL's reset.
		const replies = await redis.multi().incr(key).expire(key, RESULTS_KEY_TTL_SECONDS).exec();
		const [incremented, expired] = replies ?? [];
		const failure = incremented?.[0] ?? expired?.[0] ?? (replies ? undefined : new Error("transaction aborted"));
		if (failure) {
			throw failure;
		}
		return Number(incremented?.[1]);
	}

	return {
		async notify(sessionId, questionId) {
			try {
				const seq = await increment(resultsSeqKey(sessionId, questionId));
				await add({ sessionId, questionId, seq });
			} catch (error) {
				throw new DependencyUnavailableError("valkey", error);
			}
		},

		async version(sessionId, questionId) {
			let value: string | null;
			try {
				value = await redis.get(resultsSeqKey(sessionId, questionId));
			} catch (error) {
				throw new DependencyUnavailableError("valkey", error);
			}
			return value === null ? 0 : Number(value);
		},
	};
}
