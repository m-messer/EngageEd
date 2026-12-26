import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { mcqResultsSchema, summariseMcq, type McqAnswer as Answer, type McqContent } from "@engageed/plugin-mcq";
import { sessionInstructorRoom, type QuestionResultsEnvelope as QuestionResults } from "@engageed/shared";
import {
	loadResultsSeams,
	resultsSeamProblems,
	type ResultsCounters,
	type ResultsDatabase,
	type ResultsSeams,
	type StoredQuestion,
} from "../support/results";

// Acceptance tests for F8 "responses", worker slice: the results processor
// (ADR-009's seq/done algorithm), criteria 9 and 10 at unit level. The
// processor is called directly with fakes for its database, its Valkey
// counters and its emitter (see tests/support/results.ts); the live spec
// proves the same against Postgres, Valkey and two API replicas.

let seams: ResultsSeams;

beforeAll(async () => {
	seams = await loadResultsSeams();
});

const sessionId = randomUUID();
const questionId = randomUUID();
const options = [0, 1, 2].map((i) => ({ id: randomUUID(), text: `Option ${i + 1}`, correct: i === 0 }));
const stored = (allowMultiple: boolean | undefined = false): StoredQuestion => ({
	type: "io.github.m-messer.engageed.mcq",
	contentVersion: 1,
	content: allowMultiple === undefined ? { options } : { allowMultiple, options },
});
const choose = (...indexes: number[]): Answer => ({ type: "io.github.m-messer.engageed.mcq", optionIds: indexes.map((i) => options[i].id) });

type Call = string;

/** A whole world of fakes: every call any of them gets is recorded, in order, in `calls`. */
function world({
	seq,
	done = 0,
	question = stored(),
	answers = [choose(0), choose(0), choose(1)] as unknown[],
}: { seq: number; done?: number; question?: StoredQuestion | null; answers?: unknown[] }) {
	const calls: Call[] = [];
	const emitted: { room: string; event: string; results: QuestionResults }[] = [];
	const logged: unknown[][] = [];
	const state = { seq, done };
	/** Runs inside each database read, before it answers: lets a test change the world mid-read. */
	const hooks: { duringRead?: () => void | Promise<void>; failWith?: { question?: Error; answers?: Error } } = {};

	const counters: ResultsCounters = {
		async done(s, q) {
			calls.push(`done:${s}:${q}`);
			return state.done;
		},
		async seq(s, q) {
			calls.push(`seq:${s}:${q}`);
			return state.seq;
		},
		async markDone(s, q, version) {
			calls.push(`markDone:${s}:${q}:${version}`);
			state.done = Math.max(state.done, version);
		},
		async resetDone(s, q, version) {
			calls.push(`resetDone:${s}:${q}:${version}`);
			state.done = version;
		},
	};
	const db: ResultsDatabase = {
		async question(s, q) {
			calls.push(`db.question:${s}:${q}`);
			await hooks.duringRead?.();
			if (hooks.failWith?.question) {
				throw hooks.failWith.question;
			}
			return question;
		},
		async answers(s, q) {
			calls.push(`db.answers:${s}:${q}`);
			await hooks.duringRead?.();
			if (hooks.failWith?.answers) {
				throw hooks.failWith.answers;
			}
			return answers;
		},
		// The answers as entries not checked yet, read through `answers` above
		// so its call record and hooks still apply; multiple choice has no groups.
		entries: async (s, q) => (await db.answers(s, q)).map((answer) => ({ answer, evaluation: null })),
		groups: async () => [],
	};
	const processor = () =>
		seams.createResultsProcessor({
			db,
			counters,
			emit: (room, event, results) => {
				calls.push(`emit:${room}:${event}`);
				emitted.push({ room, event, results });
			},
			log: (...args: unknown[]) => {
				logged.push(args);
			},
		});
	const dbCalls = () => calls.filter((call) => call.startsWith("db."));
	const markDones = () => calls.filter((call) => call.startsWith("markDone"));
	return { calls, emitted, logged, state, hooks, processor, dbCalls, markDones };
}

const job = (seq: number) => ({ sessionId, questionId, seq });

/** The results a push must carry for these answers at this version: the multiple-choice plugin's tally, the count and the ids. */
const expectedResults = (question: StoredQuestion, answers: Answer[], version: number) => ({
	sessionId,
	questionId,
	version,
	responseCount: answers.length,
	...summariseMcq(
		question.content as McqContent,
		answers.map((answer) => ({ answer, evaluation: null })),
	),
});

describe("the results processor", () => {
	it("is exported by src/results.ts as tests/support/results.ts documents", () => {
		expect(resultsSeamProblems().filter((problem) => problem.includes("src/results"))).toEqual([]);
	});

	describe("skips a job an earlier tally already covered (done >= seq)", () => {
		for (const [done, seq] of [
			[5, 5],
			[9, 4],
		]) {
			it(`done ${done}, seq ${seq}: no database read, no push, nothing marked done`, async () => {
				const w = world({ seq: 9, done });

				await expect(w.processor()(job(seq))).resolves.toBeUndefined();

				expect(w.calls).toContain(`done:${sessionId}:${questionId}`);
				expect(w.dbCalls()).toEqual([]);
				expect(w.emitted).toEqual([]);
				expect(w.markDones()).toEqual([]);
			});
		}
	});

	describe("tallies a job no tally has covered yet", () => {
		it("emits exactly one session:results to the session's instructor room, with the multiple-choice plugin's counts", async () => {
			const answers = [choose(0), choose(0), choose(1)];
			const w = world({ seq: 3, done: 0, answers });

			await w.processor()(job(3));

			expect(w.emitted).toHaveLength(1);
			const [push] = w.emitted;
			expect(push.room).toBe(sessionInstructorRoom(sessionId));
			expect(push.event).toBe("session:results");
			expect(mcqResultsSchema.safeParse(push.results).success, JSON.stringify(push.results)).toBe(true);
			expect(push.results).toEqual(expectedResults(stored(), answers, 3));
			// Spelled out too, so the test does not only agree with the summariser.
			expect(push.results).toEqual({
				sessionId,
				questionId,
				version: 3,
				type: "io.github.m-messer.engageed.mcq",
				options: [
					{ optionId: options[0].id, count: 2 },
					{ optionId: options[1].id, count: 1 },
					{ optionId: options[2].id, count: 0 },
				],
				responseCount: 3,
			});
		});

		it("reads seq before it reads Postgres", async () => {
			const w = world({ seq: 4, done: 1 });

			await w.processor()(job(2));

			const seqAt = w.calls.indexOf(`seq:${sessionId}:${questionId}`);
			const firstRead = w.calls.findIndex((call) => call.startsWith("db."));
			expect(seqAt, w.calls.join("\n")).toBeGreaterThanOrEqual(0);
			expect(firstRead, w.calls.join("\n")).toBeGreaterThan(seqAt);
		});

		it("pushes the version it read before the read, not one an answer arriving during the read bumped seq to", async () => {
			const w = world({ seq: 4, done: 1 });
			// Another answer commits and INCRs seq while the worker is reading.
			w.hooks.duringRead = () => {
				w.state.seq = 5;
			};

			await w.processor()(job(4));

			expect(w.emitted.map((push) => push.results.version)).toEqual([4]);
			expect(w.markDones()).toEqual([`markDone:${sessionId}:${questionId}:4`]);
		});

		it("pushes the current seq as its version, which may be past the job's own seq", async () => {
			const w = world({ seq: 7, done: 2 });

			await w.processor()(job(3));

			expect(w.emitted.map((push) => push.results.version)).toEqual([7]);
			expect(w.markDones()).toEqual([`markDone:${sessionId}:${questionId}:7`]);
		});

		it("marks the version done only after it has emitted the push", async () => {
			const w = world({ seq: 3 });

			await w.processor()(job(3));

			const emittedAt = w.calls.findIndex((call) => call.startsWith("emit:"));
			const markedAt = w.calls.findIndex((call) => call.startsWith("markDone"));
			expect(emittedAt, w.calls.join("\n")).toBeGreaterThanOrEqual(0);
			expect(markedAt, w.calls.join("\n")).toBeGreaterThan(emittedAt);
			expect(w.markDones()).toEqual([`markDone:${sessionId}:${questionId}:3`]);
		});

		it("lets a job that overlaps a slower one push and mark its own, higher version", async () => {
			const w = world({ seq: 1 });
			let releaseSlow: () => void = () => undefined;
			const slow = new Promise<void>((resolve) => {
				releaseSlow = resolve;
			});
			let reads = 0;
			w.hooks.duringRead = async () => {
				// The first job's reads wait until the second job has finished.
				if (++reads <= 2 && w.state.seq === 1) {
					await slow;
				}
			};
			const process = w.processor();

			const first = process(job(1));
			await new Promise((resolve) => setTimeout(resolve, 10));
			w.state.seq = 2;
			const second = process(job(2));
			await second;
			releaseSlow();
			await first;

			// The slower job's lower push may follow (clients keep the highest
			// version), but it never marks done past what it pushed.
			const versions = w.emitted.map((push) => push.results.version);
			expect(versions).toContain(2);
			expect(versions.every((version) => version === 1 || version === 2)).toBe(true);
			expect(w.markDones()).toContain(`markDone:${sessionId}:${questionId}:2`);
			for (const call of w.markDones()) {
				expect(versions).toContain(Number(call.split(":").at(-1)));
			}
		});
	});

	describe("criterion 10: a question that allows several options", () => {
		it("counts every selected option, and responseCount counts participants", async () => {
			const answers = [choose(0, 1), choose(1, 2), choose(1)];
			const w = world({ seq: 3, question: stored(true), answers });

			await w.processor()(job(3));

			expect(w.emitted).toHaveLength(1);
			expect(w.emitted[0].results).toEqual({
				sessionId,
				questionId,
				version: 3,
				type: "io.github.m-messer.engageed.mcq",
				options: [
					{ optionId: options[0].id, count: 1 },
					{ optionId: options[1].id, count: 3 },
					{ optionId: options[2].id, count: 1 },
				],
				responseCount: 3,
			});
		});

		it("tallies a question stored before allowMultiple existed", async () => {
			const w = world({ seq: 1, question: stored(undefined), answers: [choose(2)] });

			await w.processor()(job(1));

			expect(w.emitted.map((push) => push.results)).toEqual([expectedResults(stored(false), [choose(2)], 1)]);
		});
	});

	describe("bad input and outages", () => {
		const invalid: [string, unknown][] = [
			["nothing", undefined],
			["null", null],
			["a string", "tally"],
			["no seq", { sessionId, questionId }],
			["seq 0", { sessionId, questionId, seq: 0 }],
			["a fractional seq", { sessionId, questionId, seq: 1.5 }],
			["seq as a string", { sessionId, questionId, seq: "3" }],
			["a session id that is not a uuid", { sessionId: "abc", questionId, seq: 1 }],
			["a question id that is not a uuid", { sessionId, questionId: "abc", seq: 1 }],
		];
		for (const [name, data] of invalid) {
			it(`rejects job data with ${name} without reading anything or pushing`, async () => {
				const w = world({ seq: 3 });

				await expect(w.processor()(data)).rejects.toBeDefined();

				expect(w.calls).toEqual([]);
				expect(w.emitted).toEqual([]);
			});
		}

		it("leaves out a stored answer that does not parse, and logs it without its value", async () => {
			const secret = "hunter2-not-an-option";
			const answers: unknown[] = [
				choose(0),
				{ type: "io.github.m-messer.engageed.mcq", optionIds: [secret] },
				{ type: "io.github.m-messer.engageed.mcq", optionIds: [] },
				`${secret} as a bare string`,
				null,
				choose(1),
			];
			const w = world({ seq: 6, answers });

			await expect(w.processor()(job(6))).resolves.toBeUndefined();

			expect(w.emitted.map((push) => push.results)).toEqual([expectedResults(stored(), [choose(0), choose(1)], 6)]);
			expect(w.emitted[0].results.responseCount).toBe(2);
			expect(w.logged.length).toBeGreaterThan(0);
			for (const line of w.logged) {
				expect(JSON.stringify(line.map(String))).not.toContain(secret);
			}
		});

		for (const read of ["question", "answers"] as const) {
			it(`rejects when Postgres fails on the ${read} read, so BullMQ retries, and pushes and marks nothing`, async () => {
				const w = world({ seq: 3 });
				w.hooks.failWith = { [read]: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" }) };

				await expect(w.processor()(job(3))).rejects.toBeDefined();

				expect(w.emitted).toEqual([]);
				expect(w.markDones()).toEqual([]);
				expect(w.state.done).toBe(0);
			});
		}
	});
});
