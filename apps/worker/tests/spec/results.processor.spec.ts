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
		resetDone: vi.fn(async () => undefined),
	};
	const db: ResultsDatabase = {
		question: vi.fn(async () => question),
		answers: vi.fn(async () => [{ type: "io.github.m-messer.engageed.mcq", optionIds: [options[0].id] }]),
		entries: vi.fn(async () => [{ answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [options[0].id] }, evaluation: null }]),
		groups: vi.fn(async () => []),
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
		["an unknown type", { type: "essay", contentVersion: 1, content: { options } }],
		["content that does not parse", { type: "io.github.m-messer.engageed.mcq", contentVersion: 1, content: { options: "hunter2" } }],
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
		const { log, process } = setup({ type: "io.github.m-messer.engageed.mcq", contentVersion: 1, content: { options } });

		await process({ sessionId, questionId, seq: 2 });

		expect(log).not.toHaveBeenCalled();
	});
});

// ADR-009's known limitation: when the counters are lost or restored older
// while `done` survives, `seq` starts again below `done`. Skipping on
// done >= job.seq would then drop every new answer.
describe("createResultsProcessor after the counters were reset (seq below done)", () => {
	function reset({ seq, done }: { seq: number; done: number }) {
		const state = { seq, done };
		const calls: string[] = [];
		const counters: ResultsCounters = {
			done: vi.fn(async () => (calls.push("done"), state.done)),
			seq: vi.fn(async () => (calls.push("seq"), state.seq)),
			markDone: vi.fn(async (_s: string, _q: string, version: number) => {
				calls.push(`markDone:${version}`);
				state.done = Math.max(state.done, version);
			}),
			resetDone: vi.fn(async (_s: string, _q: string, version: number) => {
				calls.push(`resetDone:${version}`);
				state.done = state.seq < state.done ? version : Math.max(state.done, version);
			}),
		};
		const db: ResultsDatabase = {
			question: vi.fn(async () => (calls.push("db"), { type: "io.github.m-messer.engageed.mcq", contentVersion: 1, content: { options } })),
			answers: vi.fn(async () => [{ type: "io.github.m-messer.engageed.mcq", optionIds: [options[1].id] }]),
			entries: vi.fn(async () => [{ answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [options[1].id] }, evaluation: null }]),
			groups: vi.fn(async () => []),
		};
		const emit = vi.fn();
		const process = createResultsProcessor({ db, counters, emit, log: vi.fn() });
		return { state, calls, counters, emit, process };
	}

	it("tallies a job whose seq is at or below done, pushes the current seq as its version and sets done to it", async () => {
		const w = reset({ seq: 1, done: 50 });

		await w.process({ sessionId, questionId, seq: 1 });

		expect(w.emit).toHaveBeenCalledTimes(1);
		expect(w.emit.mock.calls[0][2]).toMatchObject({ sessionId, questionId, version: 1, responseCount: 1 });
		expect(w.state.done).toBe(1);
		expect(w.counters.resetDone).toHaveBeenCalledWith(sessionId, questionId, 1);
		expect(w.counters.markDone).not.toHaveBeenCalled();
	});

	it("reads seq before it reads Postgres, and resets done only after the push", async () => {
		const w = reset({ seq: 3, done: 50 });

		await w.process({ sessionId, questionId, seq: 2 });

		expect(w.calls.indexOf("seq")).toBeLessThan(w.calls.indexOf("db"));
		expect(w.calls.at(-1)).toBe("resetDone:3");
		expect(w.state.done).toBe(3);
	});

	it("still skips a covered job when seq is at or above done", async () => {
		const w = reset({ seq: 9, done: 5 });

		await w.process({ sessionId, questionId, seq: 3 });

		expect(w.emit).not.toHaveBeenCalled();
		expect(w.calls).not.toContain("db");
		expect(w.counters.markDone).not.toHaveBeenCalled();
		expect(w.counters.resetDone).not.toHaveBeenCalled();
	});
});
