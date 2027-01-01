import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { sessionInstructorRoom, sessionPresenterRoom } from "@engageed/shared";
import { createResultsProcessor, type ResultsCounters, type ResultsDatabase } from "../../src/results";

// The results processor's pushes to the presenter room (ADR-017), with fakes
// for its database, counters and emitters. Against Postgres, Valkey and two
// API replicas in results.live.spec.ts.

const sessionId = randomUUID();
const questionId = randomUUID();
const options = [0, 1].map((index) => ({ id: randomUUID(), text: `Option ${index + 1}`, correct: index === 0 }));
const type = "io.github.m-messer.engageed.mcq";

function setup(resultsShownToPresenters: boolean) {
	const counters: ResultsCounters = {
		done: vi.fn(async () => 0),
		seq: vi.fn(async () => 3),
		markDone: vi.fn(async () => undefined),
		resetDone: vi.fn(async () => undefined),
	};
	const answers = [{ type, optionIds: [options[0].id] }, { type, optionIds: [options[1].id] }];
	const db: ResultsDatabase = {
		question: vi.fn(async () => ({ type, contentVersion: 1, content: { options } })),
		answers: vi.fn(async () => answers),
		entries: vi.fn(async () => answers.map((answer) => ({ answer, evaluation: null }))),
		groups: vi.fn(async () => []),
		presenterSeesResults: vi.fn(async () => resultsShownToPresenters),
	};
	const emitted: { room: string; event: string; payload: unknown }[] = [];
	const record = (room: string, event: string, payload: unknown) => {
		emitted.push({ room, event, payload });
	};
	const process = createResultsProcessor({ db, counters, emit: record, emitToPresenters: record, log: vi.fn() });
	return { db, counters, emitted, process };
}

const job = { sessionId, questionId, seq: 3 };

describe("the results processor and the presenter room (ADR-017)", () => {
	it("sends the presenter room the answer count with the results' version, and not the results while they are hidden", async () => {
		const { db, emitted, process } = setup(false);

		await process(job);

		expect(emitted.map(({ room, event }) => [room, event])).toEqual([
			[sessionInstructorRoom(sessionId), "session:results"],
			[sessionPresenterRoom(sessionId), "session:responseCount"],
		]);
		expect(emitted[1].payload).toEqual({ sessionId, questionId, version: 3, responseCount: 2 });
		expect(db.presenterSeesResults).toHaveBeenCalledWith(sessionId, questionId);
	});

	it("also sends the presenter room the instructor room's results while they are shown or revealed", async () => {
		const { emitted, process } = setup(true);

		await process(job);

		expect(emitted.map(({ room, event }) => [room, event])).toEqual([
			[sessionInstructorRoom(sessionId), "session:results"],
			[sessionPresenterRoom(sessionId), "session:responseCount"],
			[sessionPresenterRoom(sessionId), "session:results"],
		]);
		expect(emitted[2].payload).toEqual(emitted[0].payload);
	});

	it("does not send the presenter room results hidden while the answers were tallied", async () => {
		const { db, emitted, process } = setup(true);
		let hidden = false;
		vi.mocked(db.presenterSeesResults!).mockImplementation(async () => !hidden);
		// The groups are read after the entries, inside the tally: the hide lands there.
		vi.mocked(db.groups).mockImplementation(async () => {
			hidden = true;
			return [];
		});

		await process(job);

		expect(emitted.map(({ room, event }) => [room, event])).toEqual([
			[sessionInstructorRoom(sessionId), "session:results"],
			[sessionPresenterRoom(sessionId), "session:responseCount"],
		]);
	});

	it("marks the version done only after every push", async () => {
		const { counters, emitted, process } = setup(true);
		vi.mocked(counters.markDone).mockImplementation(async () => {
			expect(emitted).toHaveLength(3);
		});

		await process(job);

		expect(counters.markDone).toHaveBeenCalledWith(sessionId, questionId, 3);
	});
});
