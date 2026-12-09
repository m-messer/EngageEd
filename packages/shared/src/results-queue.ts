import { z } from "zod";

/**
 * Live results (ADR-009). After storing an answer, the API increments the
 * question's `seq` counter and queues a job carrying the new value; the
 * worker tallies the answers and records the highest `seq` it has covered
 * in `done`, so a job whose `seq` is already covered is skipped. The API and
 * the worker must agree on these names.
 */

/** The BullMQ queue of results jobs. */
export const RESULTS_QUEUE_NAME = "engageed-results";

/** The name of every results job; the worker reads the job's data, not its name. */
export const RESULTS_JOB_NAME = "tally";

/** RESULTS_BATCH_MS's default: how long a job waits, so a burst of answers is tallied a few times rather than once each. */
export const DEFAULT_RESULTS_BATCH_MS = 150;

/**
 * How many times a job runs before BullMQ gives up on it. Without retries a
 * failed tally of a burst's last answer would leave the instructor's counts
 * stale until the next answer, since no later job would correct them. The
 * worker's processor is idempotent, so running it again is safe.
 */
export const RESULTS_JOB_ATTEMPTS = 5;

/** The delay before the first retry, doubling each time (0.5s, 1s, 2s, 4s). */
export const RESULTS_JOB_BACKOFF_MS = 500;

/** The options of a results job, as the API adds one after an answer and the worker after a check. */
export type ResultsJobOptions = {
	delay: number;
	attempts: number;
	backoff: { type: "exponential"; delay: number };
};

/** The options of a results job that waits `batchMs` before it runs. */
export const resultsJobOptions = (batchMs: number): ResultsJobOptions => ({
	delay: batchMs,
	attempts: RESULTS_JOB_ATTEMPTS,
	backoff: { type: "exponential", delay: RESULTS_JOB_BACKOFF_MS },
});

/** How long the counters live after their last change: longer than any session's question is open. */
export const RESULTS_KEY_TTL_SECONDS = 24 * 60 * 60;

const resultsKey = (sessionId: string, questionId: string, counter: "seq" | "done") =>
	`engageed:results:${sessionId.toLowerCase()}:${questionId.toLowerCase()}:${counter}`;

/** Incremented by the API after each stored answer; its value is the version a tally covers. */
export const resultsSeqKey = (sessionId: string, questionId: string) => resultsKey(sessionId, questionId, "seq");

/** The highest `seq` the worker has pushed results for. */
export const resultsDoneKey = (sessionId: string, questionId: string) => resultsKey(sessionId, questionId, "done");

/** A results job: tally this question, at least as far as `seq`. */
export const resultsJobSchema = z.object({
	sessionId: z.uuid(),
	questionId: z.uuid(),
	seq: z.number().int().min(1),
});

export type ResultsJob = z.infer<typeof resultsJobSchema>;
