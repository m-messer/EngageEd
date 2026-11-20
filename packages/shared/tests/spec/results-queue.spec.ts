import { describe, expect, it } from "vitest";
import {
	RESULTS_KEY_TTL_SECONDS,
	RESULTS_QUEUE_NAME,
	resultsDoneKey,
	resultsJobSchema,
	resultsSeqKey,
} from "../../src/results-queue.js";

const SESSION_ID = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const QUESTION_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

describe("results queue", () => {
	it("names the queue and the counters the API and the worker share", () => {
		expect(RESULTS_QUEUE_NAME).toBe("engageed-results");
		expect(resultsSeqKey(SESSION_ID.toUpperCase(), QUESTION_ID)).toBe(`engageed:results:${SESSION_ID}:${QUESTION_ID}:seq`);
		expect(resultsDoneKey(SESSION_ID, QUESTION_ID.toUpperCase())).toBe(`engageed:results:${SESSION_ID}:${QUESTION_ID}:done`);
	});

	it("keeps the counters for a day", () => {
		expect(RESULTS_KEY_TTL_SECONDS).toBe(24 * 60 * 60);
	});

	it("describes a job", () => {
		const job = { sessionId: SESSION_ID, questionId: QUESTION_ID, seq: 1 };
		expect(resultsJobSchema.parse(job)).toEqual(job);
		expect(resultsJobSchema.safeParse({ ...job, seq: 0 }).success).toBe(false);
	});
});
