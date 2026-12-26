import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { createCheckerFacade } from "@engageed/checkers";
import { createFakeChecker } from "@engageed/checkers/testing";
import { responses, schema, users } from "@engageed/db";
import { createQuestionRegistry } from "@engageed/plugin-sdk";
import { SHORT_CHECKED_TYPE, SHORT_TYPE, shortCheckedPlugin, shortPlugin } from "@engageed/plugin-sdk/testing";
import { mcqServerPlugin } from "@engageed/plugins";
import type { EvaluateJob } from "@engageed/shared";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../../api/tests/support/services";
import { type PinnedQuestion, seedPinnedQuestion } from "../support/pinned";
import { createEvaluateProcessor } from "../../src/evaluate";

// F14 "freeze plugin contract v1", worker slice, criterion W1 (ADR-015): the
// evaluate job decides through the registry. A type with no installed checker
// is skipped with a log line and no checker call; a type whose plugin has a
// checker part is checked through the request that part builds, from the
// content read at its stored version. The seam: `createEvaluateProcessor`
// takes an optional `registry` (a QuestionRegistry of server plugins), which
// defaults to the registry of the installed PLUGINS.
//
// Postgres only; skipped when it does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("evaluate through the registry (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

const UNINSTALLED_TYPE = "org.example.not-installed";

describe.skipIf(!reachable)("evaluate through the registry against a live Postgres", () => {
	let database: { url: string; drop: () => Promise<void> };
	let pool: Pool;
	let db: NodePgDatabase<typeof schema>;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		pool = new Pool({ connectionString: database.url });
		pool.on("error", () => undefined);
		db = drizzle(pool, { schema });
	});

	afterAll(async () => {
		await pool?.end().catch(() => undefined);
		await database?.drop();
	});

	beforeEach(async () => {
		await db.delete(users);
	});

	const checkedRegistry = createQuestionRegistry([mcqServerPlugin, shortPlugin, shortCheckedPlugin]);
	const uncheckedRegistry = createQuestionRegistry([mcqServerPlugin, shortPlugin]);

	/** A processor over a real facade whose only checker is a fake for the checked short type, and what it recorded. */
	function setup(registry?: ReturnType<typeof createQuestionRegistry>) {
		const checker = createFakeChecker<Record<never, never>>({
			mode: "answer",
			results: { paris: { correct: true, canonical: "paris" } },
		});
		const facade = createCheckerFacade({ checkers: { [SHORT_CHECKED_TYPE]: checker }, timeoutMs: 1000, log: () => undefined });
		const log = vi.fn();
		const notifyResults = vi.fn(async () => undefined);
		const process = createEvaluateProcessor({
			database: db,
			facade,
			notifyResults,
			log,
			...(registry === undefined ? {} : { registry }),
		} as Parameters<typeof createEvaluateProcessor>[0]);
		return { checker, log, notifyResults, process };
	}

	const jobFor = ({ sessionId, questionId, responseIds }: PinnedQuestion): EvaluateJob => ({
		sessionId,
		questionId,
		responseId: responseIds[0],
		revision: 1,
	});

	async function storedEvaluation(responseId: string): Promise<unknown> {
		const [row] = await db.select({ evaluation: responses.evaluation }).from(responses).where(eq(responses.id, responseId));
		return row.evaluation;
	}

	const mcqOptions = [0, 1].map((index) => ({ id: randomUUID(), text: `Option ${index}`, correct: index === 0 }));

	describe("an answer of a type with no installed checker is skipped", () => {
		it.each([
			["mcq, an installed type with no checker part", "io.github.m-messer.engageed.mcq", { options: mcqOptions }, () => ({ type: "io.github.m-messer.engageed.mcq", optionIds: [mcqOptions[0].id] }), undefined],
			["the short type, a third-party type with no checker part", SHORT_TYPE, { answers: ["Paris"] }, () => ({ type: SHORT_TYPE, text: "Paris" }), uncheckedRegistry],
			["a type no plugin installs", UNINSTALLED_TYPE, { anything: true }, () => ({ type: UNINSTALLED_TYPE }), undefined],
		] as const)("%s", async (_name, type, content, answer, registry) => {
			const seeded = await seedPinnedQuestion(db, {
				type,
				contentVersion: type === SHORT_TYPE ? 2 : 1,
				content,
				answers: [answer()],
			});
			const { checker, log, notifyResults, process } = setup(registry);

			await expect(process(jobFor(seeded), { finalAttempt: false })).resolves.toBeUndefined();

			expect(log).toHaveBeenCalledWith(`evaluate: a ${type} answer has no installed checker; job skipped`);
			expect(checker.calls.check).toEqual([]);
			expect(checker.calls.equivalent).toEqual([]);
			expect(notifyResults).not.toHaveBeenCalled();
			expect(await storedEvaluation(seeded.responseIds[0])).toBeNull();
		});

		it("skips a checked plugin's type when the registry the processor was given does not install it", async () => {
			const seeded = await seedPinnedQuestion(db, {
				type: SHORT_CHECKED_TYPE,
				contentVersion: 2,
				content: { answers: ["Paris"] },
				answers: [{ type: SHORT_CHECKED_TYPE, text: "paris" }],
			});
			const { checker, log, process } = setup(uncheckedRegistry);

			await process(jobFor(seeded), { finalAttempt: false });

			expect(log).toHaveBeenCalledWith(`evaluate: a ${SHORT_CHECKED_TYPE} answer has no installed checker; job skipped`);
			expect(checker.calls.check).toEqual([]);
		});
	});

	describe("an answer of a type with an installed checker is checked through its plugin", () => {
		it("builds the check from the plugin's toCheckRequest and stores the verdict", async () => {
			const seeded = await seedPinnedQuestion(db, {
				type: SHORT_CHECKED_TYPE,
				contentVersion: 2,
				content: { answers: ["Paris", "Lutetia"] },
				answers: [{ type: SHORT_CHECKED_TYPE, text: "paris" }],
			});
			const { checker, notifyResults, process } = setup(checkedRegistry);

			await process(jobFor(seeded), { finalAttempt: false });

			expect(checker.calls.check).toEqual([{ references: ["Paris", "Lutetia"], response: "paris", settings: {} }]);
			expect(await storedEvaluation(seeded.responseIds[0])).toMatchObject({ status: "evaluated", correct: true, canonical: "paris" });
			expect(notifyResults).toHaveBeenCalledTimes(1);
		});

		it("reads content stored at an older version through the plugin's upgrade steps before building the check", async () => {
			const seeded = await seedPinnedQuestion(db, {
				type: SHORT_CHECKED_TYPE,
				contentVersion: 1,
				content: { answer: "Paris" },
				answers: [{ type: SHORT_CHECKED_TYPE, text: "paris" }],
			});
			const { checker, process } = setup(checkedRegistry);

			await process(jobFor(seeded), { finalAttempt: false });

			expect(checker.calls.check).toEqual([{ references: ["Paris"], response: "paris", settings: {} }]);
			expect(await storedEvaluation(seeded.responseIds[0])).toMatchObject({ status: "evaluated", correct: true });
		});

		it("stores could not check, with no checker call, for an answer that does not parse as the plugin's", async () => {
			const seeded = await seedPinnedQuestion(db, {
				type: SHORT_CHECKED_TYPE,
				contentVersion: 2,
				content: { answers: ["Paris"] },
				answers: [{ type: SHORT_CHECKED_TYPE, text: "" }],
			});
			const { checker, log, process } = setup(checkedRegistry);

			await process(jobFor(seeded), { finalAttempt: false });

			expect(checker.calls.check).toEqual([]);
			expect(await storedEvaluation(seeded.responseIds[0])).toEqual({ status: "failed", reason: "rejected" });
			expect(log).toHaveBeenCalledWith(`evaluate: a stored ${SHORT_CHECKED_TYPE} question or answer does not parse; stored as rejected`);
		});

		it("stores could not check, with no checker call, for content stored at a version the plugin does not read", async () => {
			const seeded = await seedPinnedQuestion(db, {
				type: SHORT_CHECKED_TYPE,
				contentVersion: 3,
				content: { answers: ["Paris"] },
				answers: [{ type: SHORT_CHECKED_TYPE, text: "paris" }],
			});
			const { checker, process } = setup(checkedRegistry);

			await process(jobFor(seeded), { finalAttempt: false });

			expect(checker.calls.check).toEqual([]);
			expect(await storedEvaluation(seeded.responseIds[0])).toEqual({ status: "failed", reason: "rejected" });
		});

		it("stores could not check for an answer whose stored type is another plugin's", async () => {
			const seeded = await seedPinnedQuestion(db, {
				type: SHORT_CHECKED_TYPE,
				contentVersion: 2,
				content: { answers: ["Paris"] },
				answers: [{ type: SHORT_TYPE, text: "paris" }],
			});
			const { checker, process } = setup(checkedRegistry);

			await process(jobFor(seeded), { finalAttempt: false });

			expect(checker.calls.check).toEqual([]);
			expect(await storedEvaluation(seeded.responseIds[0])).toEqual({ status: "failed", reason: "rejected" });
		});
	});
});
