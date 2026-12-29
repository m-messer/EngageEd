import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { Redis } from "ioredis";
import { eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
	type Checker,
	createCheckerFacade,
	type CheckResult,
} from "@engageed/checkers";
import { createFakeChecker, type FakeChecker, type FakeCheckerBehaviour } from "@engageed/checkers/testing";
import {
	collections,
	databaseNow,
	participants,
	questions,
	responses,
	schema,
	sessions,
	users,
} from "@engageed/db";
import {
	answerEvaluationSchema,
	type EvaluateJob,
	RESULTS_KEY_TTL_SECONDS,
	type ResultsJob,
	resultsSeqKey,
} from "@engageed/shared";
import type { MathsExpressionCheckSettings } from "@engageed/plugin-maths-expression/server";
import type { StackCheckSettings } from "@engageed/plugin-stack/server";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../../api/tests/support/services";
import { insertPinnedResponse, pinHead } from "../../../api/tests/support/pins";
import { valkeyDatabase } from "../../../api/tests/support/processes";
import { valkeyDatabaseOf } from "../../../api/tests/support/valkey-databases";
import { evaluateSeamProblems, type EvaluateSeams, loadEvaluateSeams, type NotifyResults } from "../support/evaluate";

// Acceptance tests for F12 "maths input", slice 3 (evaluate), criteria 4 and
// 5 on the worker's side (ADR-012, ADR-013): the evaluate job's processor
// (see tests/support/evaluate.ts) on a live Postgres, through a real checker
// facade over the fake checker from @engageed/checkers/testing. The API
// cannot author maths questions yet, so the questions, the session's pin and
// the responses are written with Drizzle as the API will write them. The
// answer groups come in the next slice (groups), so these tests do not say
// which group an answer joins, only that its check is stored as the contract
// says. The results notifier is checked against a live Valkey.
//
// Drizzle's `responses.evaluation` and `responses.answerRevision` are the
// columns this slice adds. Uses the same services and variables as the
// API's live specs (TEST_DATABASE_URL, TEST_REDIS_URL, REQUIRE_TEST_SERVICES),
// and a Valkey database of its own (tests/support/valkey-databases.ts in the
// API); skipped when
// Postgres or Valkey does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

const isolatedRedisUrl = valkeyDatabase(redisUrl, valkeyDatabaseOf(import.meta.filename));

describe.runIf(servicesRequired && !reachable)("answer checks (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

/** Each checker call's time limit in these tests: short, so a hung checker times out quickly. */
const TIMEOUT_MS = 100;

/** A column of `responses` that this slice adds, or a failure that names it while it does not exist. */
function newColumn(name: "evaluation" | "answerRevision"): AnyPgColumn {
	const column = (responses as unknown as Record<string, AnyPgColumn | undefined>)[name];
	if (column === undefined) {
		throw new Error(`@engageed/db's responses table has no ${name} column yet`);
	}
	return column;
}

type ResponseUpdate = Partial<typeof responses.$inferInsert> & { answerRevision?: number; evaluation?: unknown };

describe.skipIf(!reachable)("answer checks against a live Postgres", () => {
	let database: { url: string; drop: () => Promise<void> };
	let pool: Pool;
	let db: NodePgDatabase<typeof schema>;
	let seams: EvaluateSeams;

	/** Every call of the processor's notifyResults, with the response's stored check as it was at that moment. */
	let notified: { sessionId: string; questionId: string; evaluations: unknown[] }[];

	beforeAll(async () => {
		seams = await loadEvaluateSeams();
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
		notified = [];
		// Everything else belongs to an instructor and goes with them.
		await db.delete(users);
	});

	/** The stored check of every response to the question in the session, in the order they were written. */
	async function evaluationsOf(sessionId: string): Promise<unknown[]> {
		const rows = await db
			.select({ evaluation: newColumn("evaluation") })
			.from(responses)
			.where(eq(responses.sessionId, sessionId))
			.orderBy(responses.createdAt, responses.id);
		return rows.map((row) => row.evaluation);
	}

	/** Records each call and what was stored when it came, so the tests can tell a tally queued before the write. */
	const recordingNotify: NotifyResults = async (sessionId, questionId) => {
		notified.push({ sessionId, questionId, evaluations: await evaluationsOf(sessionId) });
	};

	/** The settings of each checked type these tests use; the checker contract itself no longer lists the types (ADR-015). */
	type SettingsByType = { "io.github.m-messer.engageed.maths-expression": MathsExpressionCheckSettings; "io.github.m-messer.engageed.stack": StackCheckSettings };
	/** The adapters a test builds the facade from, by type. */
	type CheckersByType = { [Type in keyof SettingsByType]?: Checker<SettingsByType[Type]> };

	/** A real facade over the given adapters, with a short time limit. */
	function facadeOver(checkers: CheckersByType) {
		return createCheckerFacade({ checkers, timeoutMs: TIMEOUT_MS, log: () => undefined });
	}

	function fake<Type extends keyof SettingsByType>(behaviour: FakeCheckerBehaviour): FakeChecker<SettingsByType[Type]> {
		return createFakeChecker<SettingsByType[Type]>(behaviour);
	}

	function processorWith(checkers: CheckersByType) {
		return seams.createEvaluateProcessor({ database: db, facade: facadeOver(checkers), notifyResults: recordingNotify, log: () => undefined });
	}

	/** The stored response: its answer, its check and its revision. */
	async function stored(responseId: string) {
		const [row] = await db
			.select({ answer: responses.answer, evaluation: newColumn("evaluation"), revision: newColumn("answerRevision") })
			.from(responses)
			.where(eq(responses.id, responseId));
		return row as { answer: unknown; evaluation: unknown; revision: unknown };
	}

	async function updateResponse(responseId: string, values: ResponseUpdate) {
		for (const name of Object.keys(values)) {
			if (name === "answerRevision" || name === "evaluation") {
				newColumn(name);
			}
		}
		await db
			.update(responses)
			.set(values as Partial<typeof responses.$inferInsert>)
			.where(eq(responses.id, responseId));
	}

	type Seeded = { sessionId: string; questionId: string; collectionId: string; responseIds: string[] };

	/**
	 * A live session of a new collection whose one question, of the given type
	 * and content, is open and pinned, with one response per answer, each at
	 * revision 1 as the API leaves a first answer.
	 */
	async function seed(type: string, content: unknown, answers: unknown[]): Promise<Seeded> {
		const [{ id: ownerId }] = await db
			.insert(users)
			.values({
				oidcIssuer: "https://idp.example.test",
				oidcSubject: randomUUID(),
				email: `${randomUUID()}@example.org`,
				displayName: "Ada",
			})
			.returning({ id: users.id });
		const [{ id: collectionId }] = await db
			.insert(collections)
			.values({ ownerId, title: "Calculus" })
			.returning({ id: collections.id });
		const [{ id: questionId }] = await db
			.insert(questions)
			.values({ collectionId, type, position: 0, prompt: "Simplify", content })
			.returning({ id: questions.id });
		const [{ id: sessionId }] = await db
			.insert(sessions)
			.values({
				ownerId,
				collectionId,
				joinCode: randomUUID().replace(/[^A-Z0-9]/gi, "").slice(0, 8).toUpperCase(),
				status: "live",
				startedAt: databaseNow(),
				currentQuestionId: questionId,
			})
			.returning({ id: sessions.id });
		await pinHead(db, sessionId, questionId);
		const responseIds: string[] = [];
		for (const [index, answer] of answers.entries()) {
			const [{ id: participantId }] = await db
				.insert(participants)
				.values({ sessionId, displayName: `Student ${index}` })
				.returning({ id: participants.id });
			const responseId = await insertPinnedResponse(db, { sessionId, collectionId, participantId, questionId, answer });
			await updateResponse(responseId, { answerRevision: 1 });
			responseIds.push(responseId);
		}
		return { sessionId, questionId, collectionId, responseIds };
	}

	const mathsContent = (acceptedAnswers: string[]) => ({ acceptedAnswers, maxGroups: 10 });
	const mathsAnswer = (latex: string) => ({ type: "io.github.m-messer.engageed.maths-expression", latex });

	/** A maths expression question accepting 2(x+1), answered with each of `latex`. */
	const seedMaths = (...latex: string[]) => seed("io.github.m-messer.engageed.maths-expression", mathsContent(["2(x+1)"]), latex.map(mathsAnswer));

	const jobFor = ({ sessionId, questionId, responseIds }: Seeded, index = 0, revision = 1): EvaluateJob => ({
		sessionId,
		questionId,
		responseId: responseIds[index],
		revision,
	});

	/** Runs the processor and settles either way, for tests that do not say whether a job ends or fails. */
	const settle = (pending: Promise<void>) => pending.then(
		() => "resolved" as const,
		() => "rejected" as const,
	);

	it("loads createEvaluateProcessor and createResultsNotifier from src/evaluate", () => {
		expect(evaluateSeamProblems()).toEqual([]);
	});

	describe("a check that gives a verdict", () => {
		it("checks the answer against the pinned accepted answers with no settings, and stores it as evaluated with the LaTeX read back", async () => {
			const seeded = await seedMaths("2x+2");
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ mode: "answer", results: { "2x+2": { correct: true, canonical: "2x+2" } } });

			await processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(seeded), { finalAttempt: false });

			expect(checker.calls.check).toEqual([{ references: ["2(x+1)"], response: "2x+2", settings: {} }]);
			const { evaluation, revision } = await stored(seeded.responseIds[0]);
			expect(answerEvaluationSchema.safeParse(evaluation).success, JSON.stringify(evaluation)).toBe(true);
			expect(evaluation).toMatchObject({ status: "evaluated", correct: true, canonical: "2x+2" });
			expect(revision).toBe(1);
		});

		it("writes the read-back as canonical only, never under the old latex key (ADR-015, K5)", async () => {
			const seeded = await seedMaths("2x+2");
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ mode: "answer", results: { "2x+2": { correct: true, canonical: "2x+2" } } });

			await processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(seeded), { finalAttempt: false });

			const { evaluation } = await stored(seeded.responseIds[0]);
			expect(evaluation).toMatchObject({ status: "evaluated", correct: true, canonical: "2x+2" });
			expect(Object.keys(evaluation as object).sort()).toEqual(["canonical", "correct", "groupId", "status"]);
		});

		it("stores an incorrect answer as evaluated and not correct, with canonical null when the checker reads none back", async () => {
			const seeded = await seedMaths("2x+1");
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ mode: "answer", results: { "2x+1": { correct: false } } });

			await processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(seeded), { finalAttempt: false });

			const { evaluation } = await stored(seeded.responseIds[0]);
			expect(answerEvaluationSchema.safeParse(evaluation).success, JSON.stringify(evaluation)).toBe(true);
			expect(evaluation).toMatchObject({ status: "evaluated", correct: false, canonical: null });
		});

		it("writes only the job's response, leaving another student's answer unchecked", async () => {
			const seeded = await seedMaths("2x+2", "2x+2");
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ mode: "answer", results: { "2x+2": { correct: true } } });

			await processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(seeded, 1), { finalAttempt: false });

			expect((await stored(seeded.responseIds[0])).evaluation).toBeNull();
			expect((await stored(seeded.responseIds[1])).evaluation).toMatchObject({ status: "evaluated", correct: true });
		});

		it("then queues exactly one tally of the question, after the check was stored (ADR-009's order)", async () => {
			const seeded = await seedMaths("2x+2");
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ mode: "answer", results: { "2x+2": { correct: true } } });

			await processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(seeded), { finalAttempt: false });

			expect(notified).toHaveLength(1);
			expect(notified[0]).toMatchObject({ sessionId: seeded.sessionId, questionId: seeded.questionId });
			expect(notified[0].evaluations[0]).toMatchObject({ status: "evaluated", correct: true });
		});

		it("checks against the version the session pins, not the question's head edited since (ADR-010)", async () => {
			const seeded = await seedMaths("2x+2");
			await db.update(questions).set({ content: mathsContent(["x^2"]) }).where(eq(questions.id, seeded.questionId));
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ mode: "answer" });

			await processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(seeded), { finalAttempt: false });

			expect(checker.calls.check.map((call) => call.references)).toEqual([["2(x+1)"]]);
		});

		it("checks every accepted answer of a maths expression question, in order", async () => {
			const seeded = await seed("io.github.m-messer.engageed.maths-expression", mathsContent(["2(x+1)", "2x+2", "2+2x"]), [mathsAnswer("x+x+2")]);
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ mode: "answer" });

			await processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(seeded), { finalAttempt: false });

			expect(checker.calls.check).toEqual([{ references: ["2(x+1)", "2x+2", "2+2x"], response: "x+x+2", settings: {} }]);
		});

		it("checks a STACK answer against the teacher answer alone, with the chosen answer test as its settings", async () => {
			const seeded = await seed("io.github.m-messer.engageed.stack", { teacherAnswer: "(x-1)(x+1)", answerTest: "FacForm", maxGroups: 10 }, [
				{ type: "io.github.m-messer.engageed.stack", latex: "(x+1)(x-1)" },
			]);
			const stack = fake<"io.github.m-messer.engageed.stack">({ mode: "answer", results: { "(x+1)(x-1)": { correct: true } } });
			const maths = fake<"io.github.m-messer.engageed.maths-expression">({ mode: "answer" });

			await processorWith({ "io.github.m-messer.engageed.maths-expression": maths, "io.github.m-messer.engageed.stack": stack })(jobFor(seeded), { finalAttempt: false });

			expect(maths.calls.check).toEqual([]);
			expect(stack.calls.check).toEqual([
				{ references: ["(x-1)(x+1)"], response: "(x+1)(x-1)", settings: { answerTest: "FacForm" } },
			]);
			expect((await stored(seeded.responseIds[0])).evaluation).toMatchObject({ status: "evaluated", correct: true, canonical: null });
			expect(notified).toHaveLength(1);
		});
	});

	describe("a check that is out of date", () => {
		it("skips a job for an older revision than the stored one: no check, no write, no tally", async () => {
			const seeded = await seedMaths("2x+2");
			await updateResponse(seeded.responseIds[0], { answerRevision: 2 });
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ mode: "answer", results: { "2x+2": { correct: true } } });

			await expect(processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(seeded, 0, 1), { finalAttempt: false })).resolves.toBeUndefined();

			expect(checker.calls.check).toEqual([]);
			expect(await stored(seeded.responseIds[0])).toMatchObject({ evaluation: null, revision: 2 });
			expect(notified).toEqual([]);
		});

		it("ends a job whose response no longer exists without a check or a tally", async () => {
			const seeded = await seedMaths("2x+2");
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ mode: "answer" });
			const job = { ...jobFor(seeded), responseId: randomUUID() };

			await expect(processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(job, { finalAttempt: false })).resolves.toBeUndefined();

			expect(checker.calls.check).toEqual([]);
			expect(notified).toEqual([]);
		});

		it("drops the check when a newer answer arrives while it runs, keeping the newer answer unchecked and queueing no tally", async () => {
			const seeded = await seedMaths("2x+2");
			const responseId = seeded.responseIds[0];
			const inner = fake<"io.github.m-messer.engageed.maths-expression">({ mode: "answer", results: { "2x+2": { correct: true } } });
			// The student answers again, as the API's upsert does, while the checker is working.
			const racing: Checker<Record<never, never>> & { checked: number } = {
				checked: 0,
				async check(request, signal): Promise<CheckResult> {
					racing.checked += 1;
					await updateResponse(responseId, { answer: mathsAnswer("3x"), answerRevision: 2, evaluation: null });
					return inner.check(request, signal);
				},
				equivalent: (first, second, settings, signal) => inner.equivalent(first, second, settings, signal),
			};

			await settle(processorWith({ "io.github.m-messer.engageed.maths-expression": racing })(jobFor(seeded), { finalAttempt: false }));

			expect(racing.checked).toBe(1);
			expect(await stored(responseId)).toEqual({ answer: mathsAnswer("3x"), evaluation: null, revision: 2 });
			expect(notified).toEqual([]);
		});
	});

	describe("a check that cannot give a verdict", () => {
		it("stores a check that times out as failed/timeout at once, without retrying, and queues the tally", async () => {
			const seeded = await seedMaths("2x+2");
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ mode: "hang" });

			await expect(processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(seeded), { finalAttempt: false })).resolves.toBeUndefined();

			expect(checker.calls.check).toHaveLength(1);
			expect((await stored(seeded.responseIds[0])).evaluation).toEqual({ status: "failed", reason: "timeout" });
			expect(notified).toHaveLength(1);
			expect(notified[0].evaluations[0]).toEqual({ status: "failed", reason: "timeout" });
		});

		it("stores an answer the checker cannot read as failed/rejected at once, never as incorrect, and queues the tally", async () => {
			const seeded = await seedMaths("\\frac{");
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ mode: "reject" });

			await expect(processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(seeded), { finalAttempt: false })).resolves.toBeUndefined();

			expect((await stored(seeded.responseIds[0])).evaluation).toEqual({ status: "failed", reason: "rejected" });
			expect(notified).toHaveLength(1);
		});

		it("fails the job for BullMQ to retry when the checker is unavailable before its last attempt, storing nothing and queueing no tally", async () => {
			const seeded = await seedMaths("2x+2");
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ mode: "fail" });

			await expect(processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(seeded), { finalAttempt: false })).rejects.toThrow();

			expect((await stored(seeded.responseIds[0])).evaluation).toBeNull();
			expect(notified).toEqual([]);
		});

		it("stores failed/unavailable when the checker is still unavailable on the last attempt, and queues the tally", async () => {
			const seeded = await seedMaths("2x+2");
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ mode: "fail" });

			await settle(processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(seeded), { finalAttempt: true }));

			expect((await stored(seeded.responseIds[0])).evaluation).toEqual({ status: "failed", reason: "unavailable" });
			expect(notified).toHaveLength(1);
			expect(notified[0].evaluations[0]).toEqual({ status: "failed", reason: "unavailable" });
		});

		it("does not store a failure over a newer answer: the last attempt's write is conditional on the revision too", async () => {
			const seeded = await seedMaths("2x+2");
			await updateResponse(seeded.responseIds[0], { answerRevision: 2 });
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ mode: "fail" });

			await settle(processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(seeded, 0, 1), { finalAttempt: true }));

			expect((await stored(seeded.responseIds[0])).evaluation).toBeNull();
			expect(notified).toEqual([]);
		});
	});

	describe("a job that is not a check", () => {
		it("rejects data that is not an evaluate job, checking nothing", async () => {
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ mode: "answer" });

			await expect(
				processorWith({ "io.github.m-messer.engageed.maths-expression": checker })({ responseId: "not-a-uuid", revision: 0 }, { finalAttempt: false }),
			).rejects.toBeDefined();

			expect(checker.calls.check).toEqual([]);
			expect(notified).toEqual([]);
		});

		it("never checks or marks an answer to a question type without a checker, such as multiple choice", async () => {
			const optionId = randomUUID();
			const seeded = await seed(
				"io.github.m-messer.engageed.mcq",
				{ allowMultiple: false, options: [{ id: optionId, text: "A", correct: true }] },
				[{ type: "io.github.m-messer.engageed.mcq", optionIds: [optionId] }],
			);
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ mode: "answer" });

			await settle(processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(seeded), { finalAttempt: true }));

			expect(checker.calls.check).toEqual([]);
			expect((await stored(seeded.responseIds[0])).evaluation).toBeNull();
			expect(notified).toEqual([]);
		});
	});

	describe("createResultsNotifier, against a live Valkey", () => {
		let redis: Redis;
		const touched: string[] = [];

		beforeAll(() => {
			redis = new Redis(isolatedRedisUrl);
			redis.on("error", () => undefined);
		});

		afterAll(async () => {
			if (touched.length > 0) {
				await redis.del(...touched);
			}
			await redis.quit().catch(() => undefined);
		});

		it("increments the question's seq with the counters' TTL and queues a tally carrying the new seq, as the API does after an answer", async () => {
			const sessionId = randomUUID();
			const questionId = randomUUID();
			const key = resultsSeqKey(sessionId, questionId);
			touched.push(key);
			const jobs: ResultsJob[] = [];
			const queue = {
				async add(_name: string, data: ResultsJob) {
					jobs.push(data);
					return { id: randomBytes(4).toString("hex") };
				},
			};
			const notify = seams.createResultsNotifier(redis, queue);

			await notify(sessionId, questionId);
			await notify(sessionId, questionId);

			expect(await redis.get(key)).toBe("2");
			const ttl = await redis.ttl(key);
			expect(ttl).toBeGreaterThan(0);
			expect(ttl).toBeLessThanOrEqual(RESULTS_KEY_TTL_SECONDS);
			expect(jobs).toEqual([
				{ sessionId, questionId, seq: 1 },
				{ sessionId, questionId, seq: 2 },
			]);
		});
	});
});
