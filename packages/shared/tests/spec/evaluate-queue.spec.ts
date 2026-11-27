import { describe, expect, it } from "vitest";
import { EVALUATE_QUEUE_NAME, evaluateJobId, evaluateJobSchema } from "../../src/evaluate-queue.js";

const SESSION_ID = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const QUESTION_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const RESPONSE_ID = "0d4f6a2b-3c5d-4e6f-9a0b-1c2d3e4f5a6b";

describe("evaluate queue", () => {
	it("names the queue the API and the worker share", () => {
		expect(EVALUATE_QUEUE_NAME).toBe("engageed-evaluate");
	});

	it("describes a job for one revision of a response", () => {
		const job = { sessionId: SESSION_ID, questionId: QUESTION_ID, responseId: RESPONSE_ID, revision: 1 };
		expect(evaluateJobSchema.parse(job)).toEqual(job);
		expect(evaluateJobSchema.safeParse({ ...job, revision: 0 }).success).toBe(false);
		expect(evaluateJobSchema.safeParse({ ...job, revision: 1.5 }).success).toBe(false);
		expect(evaluateJobSchema.safeParse({ ...job, responseId: "nope" }).success).toBe(false);
	});

	it("gives one job id per revision of a response, without a colon", () => {
		expect(evaluateJobId(RESPONSE_ID.toUpperCase(), 3)).toBe(`evaluate-${RESPONSE_ID}-3`);
		expect(evaluateJobId(RESPONSE_ID, 3)).not.toBe(evaluateJobId(RESPONSE_ID, 4));
		expect(evaluateJobId(RESPONSE_ID, 3)).not.toContain(":");
	});
});
