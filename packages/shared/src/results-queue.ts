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
