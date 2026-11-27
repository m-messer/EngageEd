import { type EvaluateJob, evaluateJobId } from "@engageed/shared";
import { DependencyUnavailableError } from "./errors";
import { DEFAULT_ADD_TIMEOUT_MS } from "./results-queue";

/** The name of every evaluate job; the worker reads the job's data, not its name. */
export const EVALUATE_JOB_NAME = "evaluate";

/**
 * How many times a job runs before BullMQ gives up on it. The worker fails a
 * job while the checker is unavailable, and stores "could not check" on the
 * last attempt (ADR-013).
 */
export const EVALUATE_JOB_ATTEMPTS = 5;

/** The delay before the first retry, doubling each time (1s, 2s, 4s, 8s). */
export const EVALUATE_JOB_BACKOFF_MS = 1000;

/** The options of a job the producer adds. */
export type EvaluateJobOptions = {
	jobId: string;
	attempts: number;
	backoff: { type: "exponential"; delay: number };
};

/** The part of a BullMQ Queue (on EVALUATE_QUEUE_NAME) the producer uses. */
export type EvaluateJobQueue = {
	add(name: string, data: EvaluateJob, options?: EvaluateJobOptions): Promise<unknown>;
};

/** The API's side of answer checks (ADR-013). */
export type EvaluateQueue = {
	/**
	 * Queues a check of the response at the revision just stored, once per
	 * revision. Rejects with `DependencyUnavailableError` when the queue fails
	 * or is slow; the answer is already stored, and sending it again stores a
	 * new revision and queues that.
	 */
	enqueue(job: EvaluateJob): Promise<void>;
};

/** `queue` is a BullMQ Queue on EVALUATE_QUEUE_NAME, on a request connection. */
export function createEvaluateQueue(
	queue: EvaluateJobQueue,
	{ addTimeoutMs = DEFAULT_ADD_TIMEOUT_MS }: { addTimeoutMs?: number } = {},
): EvaluateQueue {
	return {
		async enqueue(job) {
			let timer: NodeJS.Timeout | undefined;
			const timeout = new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`adding the job took over ${addTimeoutMs}ms`)), addTimeoutMs);
			});
			const options: EvaluateJobOptions = {
				jobId: evaluateJobId(job.responseId, job.revision),
				attempts: EVALUATE_JOB_ATTEMPTS,
				backoff: { type: "exponential", delay: EVALUATE_JOB_BACKOFF_MS },
			};
			try {
				// A late add still lands; the job id keeps it to one job per revision.
				await Promise.race([queue.add(EVALUATE_JOB_NAME, job, options), timeout]);
			} catch (error) {
				throw new DependencyUnavailableError("valkey", error);
			} finally {
				clearTimeout(timer);
			}
		},
	};
}
