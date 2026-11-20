import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createResultsProcessor, type ResultsCounters, type ResultsDatabase, type StoredQuestion } from "../../src/results";

// What the acceptance tests leave open: a job whose question is not one of
// the session's collection's, or whose stored content no longer parses.

const sessionId = randomUUID();
const questionId = randomUUID();
const options = [0, 1].map((i) => ({ id: randomUUID(), text: `Option ${i}`, correct: i === 0 }));

function setup(question: StoredQuestion | null) {
	const counters: ResultsCounters = {
		done: vi.fn(async () => 0),
		seq: vi.fn(async () => 2),
		markDone: vi.fn(async () => undefined),
	};
	const db: ResultsDatabase = {
		question: vi.fn(async () => question),
		answers: vi.fn(async () => [{ type: "mcq", optionIds: [options[0].id] }]),
	};
	const emit = vi.fn();
	const log = vi.fn();
	const process = createResultsProcessor({ db, counters, emit, log });
	return { counters, emit, log, process };
}

describe("createResultsProcessor", () => {
	it("pushes nothing and marks nothing done when the question is not the session's", async () => {
		const { counters, emit, log, process } = setup(null);

		await expect(process({ sessionId, questionId, seq: 2 })).resolves.toBeUndefined();

		expect(emit).not.toHaveBeenCalled();
		expect(counters.markDone).not.toHaveBeenCalled();
		expect(log).toHaveBeenCalledWith("results: no such question in the session; job skipped");
	});

	for (const [name, question] of [
		["an unknown type", { type: "essay", content: { options } }],
		["content that does not parse", { type: "mcq", content: { options: "hunter2" } }],
	] as const) {
		it(`pushes nothing for a question with ${name}, and logs no content`, async () => {
			const { counters, emit, log, process } = setup(question);

			await expect(process({ sessionId, questionId, seq: 2 })).resolves.toBeUndefined();

			expect(emit).not.toHaveBeenCalled();
			expect(counters.markDone).not.toHaveBeenCalled();
			expect(JSON.stringify(log.mock.calls)).not.toContain("hunter2");
		});
	}

	it("logs nothing when every stored answer parses", async () => {
		const { log, process } = setup({ type: "mcq", content: { options } });

		await process({ sessionId, questionId, seq: 2 });

		expect(log).not.toHaveBeenCalled();
	});
});
