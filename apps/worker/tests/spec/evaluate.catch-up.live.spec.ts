import { eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { responses, schema, users } from "@engageed/db";
import { SHORT_CHECKED_TYPE, shortCheckedPlugin } from "@engageed/plugin-sdk/testing";
import { hostOver, InstalledPlugins, pluginArchive, type TestArchive, TICK } from "../../../../packages/plugin-host/tests/support/plugins";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../../api/tests/support/services";
import { createEvaluateProcessor } from "../../src/evaluate";
import { seedPinnedQuestion } from "../support/pinned";

// F15, slice servers (ADR-016): before an answer's check is skipped for want
// of a plugin, or of one that reads its question's content, the worker reads
// the installed plugins again, once. The host is real, over installed plugins
// kept in memory; how often it reads them shows how often a job caught up.
//
// Postgres only; skipped when it does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

const SECRET = "hunter2";

describe.runIf(servicesRequired && !reachable)("an answer check that lacks its plugin (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

describe.skipIf(!reachable)("an answer check that lacks its plugin", () => {
	let database: { url: string; drop: () => Promise<void> };
	let pool: Pool;
	let db: NodePgDatabase<typeof schema>;
	let older: TestArchive;
	let newer: TestArchive;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		pool = new Pool({ connectionString: database.url });
		pool.on("error", () => undefined);
		db = drizzle(pool, { schema });
		older = await pluginArchive(TICK, { envName: "TICK" });
		newer = await pluginArchive(TICK, { envName: "TICK", contentVersion: 2 }, "2.0.0");
	});

	afterAll(async () => {
		await pool?.end().catch(() => undefined);
		await database?.drop();
	});

	beforeEach(async () => {
		await db.delete(users);
	});

	/** Runs the check over a host that has read what was installed, once more has been committed that nobody announced. */
	async function run(
		question: { type: string; contentVersion: number; content: unknown },
		{ before = [], committed }: { before?: TestArchive[]; committed: TestArchive[] },
	) {
		const seeded = await seedPinnedQuestion(db, { ...question, answers: [{ type: question.type, text: SECRET }] });
		const installed = new InstalledPlugins(before);
		const { host } = hostOver(installed, { bundled: [shortCheckedPlugin] });
		await host.refresh();
		installed.set(...committed);
		installed.list.mockClear();
		const logged: string[] = [];
		const notifyResults = vi.fn(async () => undefined);
		const process = createEvaluateProcessor({
			database: db,
			facade: host.facade(({ checkers }) => checkers),
			notifyResults,
			log: (message) => logged.push(message),
			registry: host.registry,
			catchUp: host.catchUp,
		});
		const job = { sessionId: seeded.sessionId, questionId: seeded.questionId, responseId: seeded.responseIds[0], revision: 1 };
		await host.run(() => process(job, { finalAttempt: true }));
		expect(logged.join("\n")).not.toContain(SECRET);
		const [{ evaluation }] = await db.select({ evaluation: responses.evaluation }).from(responses).where(eq(responses.id, job.responseId));
		return { evaluation, logged, tallies: notifyResults.mock.calls.length, timesRead: installed.list.mock.calls.length };
	}

	const tick = (contentVersion: number) => ({ type: TICK, contentVersion, content: { secret: SECRET } });

	it("checks an answer whose type arrives as it catches up", async () => {
		const { evaluation, tallies, timesRead } = await run(tick(1), { committed: [older] });

		expect(evaluation).toMatchObject({ status: "evaluated", correct: true });
		expect(tallies).toBe(1);
		expect(timesRead).toBe(1);
	});

	it("checks an answer to content that the plugin reads once it catches up", async () => {
		const { evaluation, tallies, timesRead } = await run(tick(2), { before: [older], committed: [newer] });

		expect(evaluation).toMatchObject({ status: "evaluated", correct: true });
		expect(tallies).toBe(1);
		expect(timesRead).toBe(1);
	});

	it.each([
		["its type is still not installed", 1, [], []],
		["its content is still newer", 2, ["older"], ["older"]],
		["its type arrives, but its content is newer", 2, [], ["older"]],
	] as const)("is skipped with a log line, having caught up once, and stored as unavailable when %s", async (_what, contentVersion, before, committed) => {
		const { evaluation, logged, tallies, timesRead } = await run(tick(contentVersion), {
			before: before.map(() => older),
			committed: committed.map(() => older),
		});

		// Never left checking, since nothing queues the check again once the
		// plugin returns; not a verdict on the answer, so sending it again checks it.
		expect(evaluation).toEqual({ status: "failed", reason: "unavailable" });
		expect(tallies).toBe(1);
		expect(logged).toHaveLength(1);
		expect(logged[0]).toContain(TICK);
		expect(logged[0]).toContain("skipped");
		expect(timesRead).toBe(1);
	});

	it("does not catch up for corrupt content, which is stored as could not check as before", async () => {
		const corrupt = { type: SHORT_CHECKED_TYPE, contentVersion: 2, content: { answers: SECRET } };

		const { evaluation, tallies, timesRead } = await run(corrupt, { committed: [older] });

		expect(evaluation).toEqual({ status: "failed", reason: "rejected" });
		expect(tallies).toBe(1);
		expect(timesRead).toBe(0);
	});
});
