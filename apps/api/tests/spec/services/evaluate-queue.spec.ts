import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { type EvaluateJob, evaluateJobId, evaluateJobSchema } from "@engageed/shared";
import { DependencyUnavailableError } from "../../../src/services/errors";

// F12 "maths input", slice 3 (evaluate), criterion 4 (ADR-013): after storing
// an answer to a checked type, the API queues an evaluate job naming the
// response and the revision it stored, one job per revision, and a Valkey
// outage answers 503 as the tally's does. The producer is
// createEvaluateQueue in src/services/evaluate-queue.ts:
//
// - createEvaluateQueue takes the BullMQ queue on EVALUATE_QUEUE_NAME (here
//   anything with `add`) and options with `addTimeoutMs`, as
//   createResultsQueue does, and returns an object whose `enqueue` takes the
//   job's data.
// - `enqueue` adds one job carrying exactly that data, with the BullMQ job id
//   evaluateJobId(responseId, revision), and with retries and backoff, since
//   the worker retries an unavailable checker (ADR-013).
// - When adding fails or takes longer than `addTimeoutMs`, `enqueue` rejects
//   with DependencyUnavailableError, which the error handler answers as 503.
//
// Loaded dynamically, so that before the module exists each test fails on
// what it checks rather than the file failing to import.

type EvaluateJobOptions = { jobId?: string; attempts?: number; backoff?: { type: string; delay: number } };

type RecordedJob = { name: string; data: unknown; options?: EvaluateJobOptions };

type EvaluateJobQueue = { add(name: string, data: EvaluateJob, options?: EvaluateJobOptions): Promise<unknown> };

type EvaluateQueue = { enqueue(job: EvaluateJob): Promise<void> };

type CreateEvaluateQueue = (queue: EvaluateJobQueue, options?: { addTimeoutMs?: number }) => EvaluateQueue;

const MODULE_PATH = "../../../src/services/evaluate-queue";

let createEvaluateQueue: CreateEvaluateQueue | undefined;
let loadProblem = "";

beforeAll(async () => {
	try {
		const loaded = (await import(/* @vite-ignore */ MODULE_PATH)) as Record<string, unknown>;
		if (typeof loaded.createEvaluateQueue === "function") {
			createEvaluateQueue = loaded.createEvaluateQueue as CreateEvaluateQueue;
		} else {
			loadProblem = `${MODULE_PATH} does not export a function createEvaluateQueue`;
		}
	} catch (error) {
		loadProblem = `${MODULE_PATH} did not load: ${String(error)}`;
	}
});

function producer(queue: EvaluateJobQueue, options?: { addTimeoutMs?: number }): EvaluateQueue {
	if (createEvaluateQueue === undefined) {
		throw new Error(loadProblem);
	}
	return createEvaluateQueue(queue, options);
}

/** A stand-in for the BullMQ queue that keeps every job it is given; `failing` makes `add` reject, `hanging` never settle. */
function recordingQueue() {
	const jobs: RecordedJob[] = [];
	const state = { failing: undefined as Error | undefined, hanging: false };
	const queue: EvaluateJobQueue = {
		async add(name, data, options) {
			if (state.failing) {
				throw state.failing;
			}
			if (state.hanging) {
				return new Promise(() => undefined);
			}
			jobs.push({ name, data, options });
			return { id: options?.jobId };
		},
	};
	return { queue, jobs, state };
}

const job = (revision = 1): EvaluateJob => ({
	sessionId: randomUUID(),
	questionId: randomUUID(),
	responseId: randomUUID(),
	revision,
});

describe("createEvaluateQueue", () => {
	it("loads from src/services/evaluate-queue", () => {
		expect(loadProblem).toBe("");
	});

	it("adds one job carrying the response and its revision, with the job id for that revision", async () => {
		const { queue, jobs } = recordingQueue();
		const sent = job(3);

		await producer(queue).enqueue(sent);

		expect(jobs).toHaveLength(1);
		expect(evaluateJobSchema.strict().parse(jobs[0].data)).toEqual(sent);
		expect(jobs[0].options?.jobId).toBe(evaluateJobId(sent.responseId, sent.revision));
	});

	it("gives each revision of a response its own job id, so a newer answer is checked too", async () => {
		const { queue, jobs } = recordingQueue();
		const first = job(1);
		const second = { ...first, revision: 2 };

		await producer(queue).enqueue(first);
		await producer(queue).enqueue(second);

		expect(jobs.map((recorded) => recorded.options?.jobId)).toEqual([
			evaluateJobId(first.responseId, 1),
			evaluateJobId(first.responseId, 2),
		]);
	});

	it("asks BullMQ to retry the job with backoff, so an unavailable checker is tried again", async () => {
		const { queue, jobs } = recordingQueue();

		await producer(queue).enqueue(job());

		expect(jobs[0].options?.attempts).toBeGreaterThanOrEqual(2);
		expect(jobs[0].options?.backoff).toMatchObject({ type: "exponential" });
		expect(jobs[0].options?.backoff?.delay).toBeGreaterThan(0);
	});

	it("rejects with DependencyUnavailableError when the queue cannot add the job", async () => {
		const { queue, state } = recordingQueue();
		state.failing = new Error("connect ECONNREFUSED 127.0.0.1:6379");

		await expect(producer(queue).enqueue(job())).rejects.toBeInstanceOf(DependencyUnavailableError);
	});

	it("rejects with DependencyUnavailableError when adding takes longer than addTimeoutMs, rather than holding the request", async () => {
		const { queue, state } = recordingQueue();
		state.hanging = true;
		const started = Date.now();

		await expect(producer(queue, { addTimeoutMs: 50 }).enqueue(job())).rejects.toBeInstanceOf(DependencyUnavailableError);
		expect(Date.now() - started).toBeLessThan(2000);
	});
});
