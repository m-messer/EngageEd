import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { and, asc, eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { type Checker, createCheckerFacade } from "@engageed/checkers";
import { createFakeChecker, type FakeChecker } from "@engageed/checkers/testing";
import {
	answerGroups,
	collections,
	databaseNow,
	participants,
	questions,
	responses,
	schema,
	sessions,
	users,
} from "@engageed/db";
import type { MathsExpressionCheckSettings } from "@engageed/plugin-maths-expression/server";
import { createMigratedTestDatabase, postgresAnswers, resolveTestDatabaseUrl, servicesRequired } from "../../../api/tests/support/services";
import { insertPinnedResponse, pinHead } from "../../../api/tests/support/pins";
import { createEvaluateProcessor } from "../../src/evaluate";

// The evaluate job's time budget across its checker calls (ADR-013,
// "Bounds"): once it is spent, grouping stops and the answer keeps its
// check as "Other". Against a live Postgres, like groups.live.spec.ts;
// skipped when Postgres does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("the evaluate job's budget (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

/** Each checker call's own time limit, well beyond the budgets below. */
const TIMEOUT_MS = 2000;

/** How long each slow call takes. */
const SLOW_CALL_MS = 80;

/** A budget two slow comparisons spend. */
const BUDGET_MS = 120;

type MathsSettings = MathsExpressionCheckSettings;

const ACCEPTED_ANSWERS = ["2(x+1)", "2x+2", "2+2x", "x+x+2", "x+2+x"];

describe.skipIf(!reachable)("the evaluate job's budget against a live Postgres", () => {
	let testDatabase: { url: string; drop: () => Promise<void> };
	let pool: Pool;
	let db: NodePgDatabase<typeof schema>;

	beforeAll(async () => {
		testDatabase = await createMigratedTestDatabase(resolved.url ?? "");
		pool = new Pool({ connectionString: testDatabase.url });
		pool.on("error", () => undefined);
		db = drizzle(pool, { schema });
	});

	afterAll(async () => {
		await pool?.end().catch(() => undefined);
		await testDatabase?.drop();
	});

	beforeEach(async () => {
		await db.delete(users);
	});

	/** A live session whose one maths question, accepting ACCEPTED_ANSWERS, is open and pinned, answered once with `latex`. */
	async function seedAnswer(latex: string) {
		const [{ id: ownerId }] = await db
			.insert(users)
			.values({ oidcIssuer: "https://idp.example.test", oidcSubject: randomUUID(), email: `${randomUUID()}@example.org`, displayName: "Ada" })
			.returning({ id: users.id });
		const [{ id: collectionId }] = await db.insert(collections).values({ ownerId, title: "Calculus" }).returning({ id: collections.id });
		const [{ id: questionId }] = await db
			.insert(questions)
			.values({ collectionId, type: "io.github.m-messer.engageed.maths-expression", position: 0, prompt: "Simplify", content: { acceptedAnswers: ACCEPTED_ANSWERS, maxGroups: 10 } })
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
		const [{ id: participantId }] = await db
			.insert(participants)
			.values({ sessionId, displayName: "Student" })
			.returning({ id: participants.id });
		const responseId = await insertPinnedResponse(db, {
			sessionId,
			collectionId,
			questionId,
			participantId,
			answer: { type: "io.github.m-messer.engageed.maths-expression", latex },
		});
		await db.update(responses).set({ answerRevision: 1 }).where(eq(responses.id, responseId));
		return { sessionId, questionId, responseId, job: { sessionId, questionId, responseId, revision: 1 } };
	}

	/** The fake, with its checks and its comparisons each first taking the given time. */
	function slowed(inner: FakeChecker<MathsSettings>, { checkMs = 0, equivalentMs = 0 }): Checker<MathsSettings> {
		return {
			async check(request, signal) {
				await delay(checkMs);
				return inner.check(request, signal);
			},
			async equivalent(first, second, settings, signal) {
				await delay(equivalentMs);
				return inner.equivalent(first, second, settings, signal);
			},
		};
	}

	function processorWith(checker: Checker<MathsSettings>, jobBudgetMs: number, tallies: string[]) {
		return createEvaluateProcessor({
			database: db,
			facade: createCheckerFacade({ checkers: { "io.github.m-messer.engageed.maths-expression": checker }, timeoutMs: TIMEOUT_MS, log: () => undefined }),
			notifyResults: async (sessionId, questionId) => {
				tallies.push(`${sessionId}/${questionId}`);
			},
			log: () => undefined,
			jobBudgetMs,
		});
	}

	async function groupCanonicalOf(sessionId: string, questionId: string) {
		const rows = await db
			.select({ canonical: answerGroups.canonical })
			.from(answerGroups)
			.where(and(eq(answerGroups.sessionId, sessionId), eq(answerGroups.questionId, questionId)))
			.orderBy(asc(answerGroups.position));
		return rows.map(({ canonical }) => canonical);
	}

	async function evaluationOf(responseId: string) {
		const [row] = await db.select({ evaluation: responses.evaluation }).from(responses).where(eq(responses.id, responseId));
		return row.evaluation;
	}

	it("stops comparing once the budget is spent, keeping the check as Other, starting no group and queuing one tally", async () => {
		// A correct answer, so the comparisons are with the correct seeds.
		const { sessionId, questionId, responseId, job } = await seedAnswer("2(1+x)");
		const inner = createFakeChecker<MathsSettings>({ mode: "answer", results: { "2(1+x)": { correct: true, canonical: "2(1+x)" } } });
		const tallies: string[] = [];

		await processorWith(slowed(inner, { equivalentMs: SLOW_CALL_MS }), BUDGET_MS, tallies)(job, { finalAttempt: false });

		expect(inner.calls.equivalent.length).toBeGreaterThan(0);
		expect(inner.calls.equivalent.length).toBeLessThan(ACCEPTED_ANSWERS.length);
		expect(await groupCanonicalOf(sessionId, questionId)).toEqual(ACCEPTED_ANSWERS);
		expect(await evaluationOf(responseId)).toEqual({ status: "evaluated", correct: true, groupId: null, canonical: "2(1+x)" });
		expect(tallies).toEqual([`${sessionId}/${questionId}`]);
	});

	it("counts the check towards the budget, so a check that spends it leaves no comparison", async () => {
		const { responseId, job } = await seedAnswer("2x+2");
		const inner = createFakeChecker<MathsSettings>({ mode: "answer", results: { "2x+2": { correct: true } } });

		await processorWith(slowed(inner, { checkMs: BUDGET_MS + SLOW_CALL_MS }), BUDGET_MS, [])(job, { finalAttempt: false });

		expect(inner.calls.check).toHaveLength(1);
		expect(inner.calls.equivalent).toEqual([]);
		expect(await evaluationOf(responseId)).toEqual({ status: "evaluated", correct: true, groupId: null, canonical: null });
	});

	it("groups as usual within the budget", async () => {
		const { sessionId, questionId, responseId, job } = await seedAnswer("2(1+x)");
		const inner = createFakeChecker<MathsSettings>({ mode: "answer", results: { "2(1+x)": { correct: true } } });

		await processorWith(inner, BUDGET_MS * 100, [])(job, { finalAttempt: false });

		expect(inner.calls.equivalent).toHaveLength(ACCEPTED_ANSWERS.length);
		expect(await groupCanonicalOf(sessionId, questionId)).toEqual([...ACCEPTED_ANSWERS, "2(1+x)"]);
		expect(await evaluationOf(responseId)).toMatchObject({ status: "evaluated", correct: true });
	});
});
