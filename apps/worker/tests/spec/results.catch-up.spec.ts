import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { SHORT_TYPE } from "@engageed/plugin-sdk/testing";
import { hostOver, InstalledPlugins, pluginArchive, type TestArchive, TICK } from "../../../../packages/plugin-host/tests/support/plugins";
import { createResultsProcessor, type ResultsCounters, type StoredQuestion } from "../../src/results";

// F15, slice servers (ADR-016): before a results job is skipped for want of a
// plugin, or of one that reads its question's content, the worker reads the
// installed plugins again, once. An announcement may not have arrived yet, and
// a skipped job is not run again. The host is real, over installed plugins
// kept in memory; how often it reads them shows how often a job caught up.

const sessionId = randomUUID();
const questionId = randomUUID();
const job = { sessionId, questionId, seq: 1 };
const SECRET = "hunter2";

describe("a results job that lacks its plugin", () => {
	let older: TestArchive;
	let newer: TestArchive;

	beforeAll(async () => {
		older = await pluginArchive(TICK);
		newer = await pluginArchive(TICK, { contentVersion: 2 }, "2.0.0");
	});

	/** Runs the job over a host that has read what was installed, once more has been committed that nobody announced. */
	async function run(question: StoredQuestion, { before = [], committed }: { before?: TestArchive[]; committed: TestArchive[] }) {
		const installed = new InstalledPlugins(before);
		const { host } = hostOver(installed);
		await host.refresh();
		installed.set(...committed);
		installed.list.mockClear();
		const emitted: unknown[] = [];
		const logged: string[] = [];
		const markDone = vi.fn(async () => undefined);
		const counters: ResultsCounters = { done: async () => 0, seq: async () => 1, markDone, resetDone: async () => undefined };
		const process = createResultsProcessor({
			db: {
				question: async () => question,
				answers: async () => [],
				entries: async () => [{ answer: { type: question.type, text: SECRET }, evaluation: null }],
				groups: async () => [],
			},
			counters,
			emit: (_room, _event, results) => emitted.push(results),
			log: (message) => logged.push(message),
			registry: host.registry,
			catchUp: host.catchUp,
		});
		await host.run(() => process(job));
		expect(logged.join("\n")).not.toContain(SECRET);
		return { emitted, logged, isDone: markDone.mock.calls.length > 0, timesRead: installed.list.mock.calls.length };
	}

	const tick = (contentVersion: number): StoredQuestion => ({ type: TICK, contentVersion, content: { secret: SECRET } });

	it("tallies a question whose type arrives as it catches up", async () => {
		const { emitted, isDone, timesRead } = await run(tick(1), { committed: [older] });

		expect(emitted).toMatchObject([{ sessionId, questionId, type: TICK, responseCount: 1 }]);
		expect(isDone).toBe(true);
		expect(timesRead).toBe(1);
	});

	it("tallies content that the plugin reads once it catches up", async () => {
		const { emitted, isDone, timesRead } = await run(tick(2), { before: [older], committed: [newer] });

		expect(emitted).toMatchObject([{ type: TICK, responseCount: 1 }]);
		expect(isDone).toBe(true);
		expect(timesRead).toBe(1);
	});

	it.each([
		["its type is still not installed", 1, [], []],
		["its content is still newer", 2, ["older"], ["older"]],
		["its type arrives, but its content is newer", 2, [], ["older"]],
	] as const)("is skipped with a log line, having caught up once, when %s", async (_what, contentVersion, before, committed) => {
		const { emitted, logged, isDone, timesRead } = await run(tick(contentVersion), {
			before: before.map(() => older),
			committed: committed.map(() => older),
		});

		expect(emitted).toEqual([]);
		expect(isDone).toBe(false);
		expect(logged).toHaveLength(1);
		expect(logged[0]).toContain(TICK);
		expect(logged[0]).toContain("skipped");
		expect(timesRead).toBe(1);
	});

	it.each([
		["is readable", { answers: ["Paris"] }, 1],
		["is corrupt", { answers: SECRET }, 0],
	])("does not catch up for an installed type whose content %s", async (_what, content, pushes) => {
		const { emitted, timesRead } = await run({ type: SHORT_TYPE, contentVersion: 2, content }, { committed: [older] });

		expect(emitted).toHaveLength(pushes);
		expect(timesRead).toBe(0);
	});
});
