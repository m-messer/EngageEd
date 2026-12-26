import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createQuestionRegistry } from "@engageed/plugin-sdk";
import { SHORT_TYPE, shortPlugin } from "@engageed/plugin-sdk/testing";
import { mcqServerPlugin } from "@engageed/plugins";
import { sessionInstructorRoom } from "@engageed/shared";
import { createResultsProcessor, type ResultsCounters, type ResultsDatabase, type StoredQuestion } from "../../src/results";

// F14 "freeze plugin contract v1", worker slice, criterion W2 (ADR-015): the
// results processor reads a pinned question's content with the registry's
// readContent, at the version it was stored, and tallies with the registry's
// summarise. The seam: `createResultsProcessor` takes an optional `registry`
// (a QuestionRegistry of server plugins), defaulting to the registry of the
// installed PLUGINS, and `StoredQuestion` carries the pinned version's
// `contentVersion`.
//
// Skipping a type no plugin installs logs "results: a <type> question is not
// installed; job skipped" (the type's name, never its content).

const sessionId = randomUUID();
const questionId = randomUUID();
const registry = createQuestionRegistry([mcqServerPlugin, shortPlugin]);

const shortAnswer = (text: string) => ({ type: SHORT_TYPE, text });

function setup(question: StoredQuestion | null, answers: unknown[], { withRegistry = true }: { withRegistry?: boolean } = {}) {
	const counters: ResultsCounters = {
		done: vi.fn(async () => 0),
		seq: vi.fn(async () => 2),
		markDone: vi.fn(async () => undefined),
		resetDone: vi.fn(async () => undefined),
	};
	const db: ResultsDatabase = {
		question: vi.fn(async () => question),
		answers: vi.fn(async () => answers),
		entries: vi.fn(async () => answers.map((answer) => ({ answer, evaluation: null }))),
		groups: vi.fn(async () => []),
	};
	const emit = vi.fn();
	const log = vi.fn();
	const process = createResultsProcessor({
		db,
		counters,
		emit,
		log,
		...(withRegistry ? { registry } : {}),
	} as Parameters<typeof createResultsProcessor>[0]);
	return { counters, emit, log, process };
}

const job = { sessionId, questionId, seq: 2 };

describe("the results processor through the registry (W2)", () => {
	it("reads a question stored at version 1 upgraded, and tallies it with the plugin's summariser", async () => {
		const { counters, emit, process } = setup(
			{ type: SHORT_TYPE, contentVersion: 1, content: { answer: "Paris" } },
			[shortAnswer("Paris"), shortAnswer(" paris "), shortAnswer("Lyon")],
		);

		await process(job);

		expect(emit).toHaveBeenCalledTimes(1);
		expect(emit).toHaveBeenCalledWith(sessionInstructorRoom(sessionId), "session:results", {
			sessionId,
			questionId,
			version: 2,
			type: SHORT_TYPE,
			responseCount: 3,
			answers: [
				{ text: "Paris", count: 2 },
				{ text: "Lyon", count: 1 },
			],
		});
		expect(counters.markDone).toHaveBeenCalledWith(sessionId, questionId, 2);
	});

	it("reads a question stored at the plugin's current version as it is", async () => {
		const { emit, process } = setup({ type: SHORT_TYPE, contentVersion: 2, content: { answers: ["Paris", "Lutetia"] } }, [shortAnswer("Paris")]);

		await process(job);

		expect(emit).toHaveBeenCalledWith(
			sessionInstructorRoom(sessionId),
			"session:results",
			expect.objectContaining({ type: SHORT_TYPE, responseCount: 1, answers: [{ text: "Paris", count: 1 }] }),
		);
	});

	it("still tallies a first-party question through the default registry", async () => {
		const options = [0, 1].map((index) => ({ id: randomUUID(), text: `Option ${index}`, correct: index === 0 }));
		const { emit, process } = setup({ type: "io.github.m-messer.engageed.mcq", contentVersion: 1, content: { options } }, [{ type: "io.github.m-messer.engageed.mcq", optionIds: [options[0].id] }], {
			withRegistry: false,
		});

		await process(job);

		expect(emit).toHaveBeenCalledWith(
			sessionInstructorRoom(sessionId),
			"session:results",
			expect.objectContaining({ type: "io.github.m-messer.engageed.mcq", responseCount: 1 }),
		);
	});

	it("counts only the answers the plugin reads, and logs how many it left out, never their values", async () => {
		const { emit, log, process } = setup(
			{ type: SHORT_TYPE, contentVersion: 2, content: { answers: ["Paris"] } },
			[shortAnswer("Paris"), shortAnswer(""), { type: "io.github.m-messer.engageed.mcq", optionIds: ["hunter2"] }],
		);

		await process(job);

		expect(emit).toHaveBeenCalledWith(
			sessionInstructorRoom(sessionId),
			"session:results",
			expect.objectContaining({ responseCount: 1, answers: [{ text: "Paris", count: 1 }] }),
		);
		expect(log).toHaveBeenCalledWith("results: left out 2 stored answers that do not parse");
		expect(JSON.stringify(log.mock.calls)).not.toContain("hunter2");
	});

	it("skips a question of a type no plugin installs, logging its type and pushing nothing", async () => {
		const { counters, emit, log, process } = setup({ type: "org.example.gone", contentVersion: 1, content: { secret: "hunter2" } }, [
			{ type: "org.example.gone" },
		]);

		await expect(process(job)).resolves.toBeUndefined();

		expect(emit).not.toHaveBeenCalled();
		expect(counters.markDone).not.toHaveBeenCalled();
		expect(log).toHaveBeenCalledWith("results: a org.example.gone question is not installed; job skipped");
		expect(JSON.stringify(log.mock.calls)).not.toContain("hunter2");
	});

	it("skips a question of an installed type whose content the plugin cannot read, as before", async () => {
		const { counters, emit, log, process } = setup({ type: SHORT_TYPE, contentVersion: 2, content: { answers: "hunter2" } }, [shortAnswer("Paris")]);

		await expect(process(job)).resolves.toBeUndefined();

		expect(emit).not.toHaveBeenCalled();
		expect(counters.markDone).not.toHaveBeenCalled();
		expect(JSON.stringify(log.mock.calls)).not.toContain("hunter2");
	});

	it("skips content stored at a version newer than the plugin reads", async () => {
		const { emit, process } = setup({ type: SHORT_TYPE, contentVersion: 3, content: { answers: ["Paris"] } }, [shortAnswer("Paris")]);

		await process(job);

		expect(emit).not.toHaveBeenCalled();
	});

	it("skips content whose upgrade step cannot read it", async () => {
		// Stored as version 1 but in version 2's shape: the step has nothing to upgrade.
		const { emit, process } = setup({ type: SHORT_TYPE, contentVersion: 1, content: { answers: ["Paris"] } }, [shortAnswer("Paris")]);

		await process(job);

		expect(emit).not.toHaveBeenCalled();
	});
});
