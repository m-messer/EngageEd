import { describe, expect, it, vi } from "vitest";
import { createEvaluateProcessor } from "../../src/evaluate";
import {
	type EvaluateConsumerFactory,
	type ResultsConsumerFactory,
	startWorker,
	type TallyQueueFactory,
	type WorkerEvaluate,
	type WorkerResults,
} from "../../src/worker";

// The evaluate job's time budget (ADR-013, "Bounds") goes from the worker's
// settings to the processor of each job. The processor is replaced here, so
// what startWorker builds it with can be read without a database.
vi.mock("../../src/evaluate", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../src/evaluate")>()),
	createEvaluateProcessor: vi.fn(() => async () => undefined),
}));

function startWith(evaluate: Partial<WorkerEvaluate>) {
	const consumer = { waitUntilReady: vi.fn(async () => undefined), close: vi.fn(async () => undefined) };
	return startWorker({
		connection: { ping: vi.fn(async () => "PONG"), quit: vi.fn(async () => "OK"), disconnect: vi.fn() },
		log: vi.fn(),
		results: { pool: { end: vi.fn() }, redis: { quit: vi.fn(), disconnect: vi.fn() }, concurrency: 1 } as unknown as WorkerResults,
		createConsumer: (() => consumer) as unknown as ResultsConsumerFactory,
		evaluate: { concurrency: 1, facade: {}, ...evaluate } as unknown as WorkerEvaluate,
		createEvaluateConsumer: (() => consumer) as unknown as EvaluateConsumerFactory,
		createTallyQueue: (() => ({ add: vi.fn(), close: vi.fn(async () => undefined) })) as unknown as TallyQueueFactory,
	});
}

describe("startWorker with a job budget", () => {
	it("builds the evaluate processor with the budget it was given", async () => {
		await startWith({ jobBudgetMs: 1234 }).ready;

		expect(vi.mocked(createEvaluateProcessor)).toHaveBeenCalledWith(expect.objectContaining({ jobBudgetMs: 1234 }));
	});
});
