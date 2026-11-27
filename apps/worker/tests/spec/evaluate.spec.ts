import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Redis } from "ioredis";
import { DEFAULT_RESULTS_BATCH_MS, RESULTS_JOB_NAME, type ResultsJob, resultsJobOptions } from "@engageed/shared";
import { createResultsNotifier } from "../../src/evaluate";

// What the live spec does not show about the worker's results notifier
// (ADR-013): the tally it queues after a check is added as the API adds one
// after an answer, and a failed counter queues nothing.

/** A stand-in for ioredis whose transaction answers with `replies`. */
function fakeRedis(replies: [Error | null, unknown][] | null): Redis {
	const transaction = {
		incr: () => transaction,
		expire: () => transaction,
		exec: async () => replies,
	};
	return { multi: () => transaction } as unknown as Redis;
}

function recordingQueue() {
	const added: { name: string; data: ResultsJob; options?: object }[] = [];
	const queue = {
		async add(name: string, data: ResultsJob, options?: object) {
			added.push({ name, data, options });
			return undefined;
		},
	};
	return { queue, added };
}

describe("createResultsNotifier", () => {
	it("queues the tally with the API's job name and options, so it is batched and retried the same way", async () => {
		const { queue, added } = recordingQueue();
		const sessionId = randomUUID();
		const questionId = randomUUID();

		await createResultsNotifier(fakeRedis([[null, 7], [null, 1]]), queue)(sessionId, questionId);

		expect(added).toEqual([
			{ name: RESULTS_JOB_NAME, data: { sessionId, questionId, seq: 7 }, options: resultsJobOptions(DEFAULT_RESULTS_BATCH_MS) },
		]);
	});

	it("rejects, queueing nothing, when the counter's transaction fails or is aborted", async () => {
		const { queue, added } = recordingQueue();
		const notify = (replies: [Error | null, unknown][] | null) => createResultsNotifier(fakeRedis(replies), queue)(randomUUID(), randomUUID());

		await expect(notify([[new Error("READONLY"), null], [null, 1]])).rejects.toThrow("READONLY");
		await expect(notify(null)).rejects.toThrow();

		expect(added).toEqual([]);
	});
});
