import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { createCheckerFacade } from "@engageed/checkers";
import { createFakeChecker } from "@engageed/checkers/testing";
import { collections, databaseNow, participants, questions, responses, schema, sessions, users } from "@engageed/db";
import type { AnswerEvaluation, EvaluateJob } from "@engageed/shared";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../../api/tests/support/services";
import { insertPinnedResponse, pinHead } from "../../../api/tests/support/pins";
import { createEvaluateProcessor } from "../../src/evaluate";

// A retried evaluate job whose earlier attempt stored a check but failed to
// queue the tally (a Valkey blip) must not check again: a second check could
// find the checker unavailable and overwrite the good evaluation. On a live
// Postgres; skipped when it does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("retried answer checks (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

describe.skipIf(!reachable)("a retried check, against a live Postgres", () => {
	let database: { url: string; drop: () => Promise<void> };
	let pool: Pool;
	let db: NodePgDatabase<typeof schema>;
	let notified: { sessionId: string; questionId: string }[];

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
		notified = [];
		await db.delete(users);
	});

	/** A live session whose one maths expression question is answered once, at revision 1, with the given stored check. */
	async function seed(evaluation: AnswerEvaluation | null) {
		const [{ id: ownerId }] = await db
			.insert(users)
			.values({ oidcIssuer: "https://idp.example.test", oidcSubject: randomUUID(), email: `${randomUUID()}@example.org`, displayName: "Ada" })
			.returning({ id: users.id });
		const [{ id: collectionId }] = await db.insert(collections).values({ ownerId, title: "Calculus" }).returning({ id: collections.id });
		const [{ id: questionId }] = await db
			.insert(questions)
			.values({ collectionId, type: "io.github.m-messer.engageed.maths-expression", position: 0, prompt: "Simplify", content: { acceptedAnswers: ["2(x+1)"], maxGroups: 10 } })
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
		const answer = { type: "io.github.m-messer.engageed.maths-expression", latex: "2x+2" };
		const responseId = await insertPinnedResponse(db, { sessionId, collectionId, participantId, questionId, answer });
		await db.update(responses).set({ answerRevision: 1, evaluation }).where(eq(responses.id, responseId));
		const job: EvaluateJob = { sessionId, questionId, responseId, revision: 1 };
		return { job, responseId };
	}

	/** A processor over a checker that is unavailable, as on the retry after a Valkey blip. */
	function processorOverUnavailableChecker() {
		const checker = createFakeChecker<Record<never, never>>({ mode: "fail" });
		const facade = createCheckerFacade({ checkers: { "io.github.m-messer.engageed.maths-expression": checker }, timeoutMs: 100, log: () => undefined });
		const process = createEvaluateProcessor({
			database: db,
			facade,
			notifyResults: async (sessionId, questionId) => {
				notified.push({ sessionId, questionId });
			},
			log: () => undefined,
		});
		return { process, checker };
	}

	async function evaluationOf(responseId: string) {
		const [row] = await db.select({ evaluation: responses.evaluation }).from(responses).where(eq(responses.id, responseId));
		return row?.evaluation;
	}

	it("keeps a check already stored for the job's revision, without checking again, and queues the tally the earlier attempt missed", async () => {
		const stored: AnswerEvaluation = { status: "evaluated", correct: true, groupId: null, canonical: "2x+2" };
		const { job, responseId } = await seed(stored);
		const { process, checker } = processorOverUnavailableChecker();

		await expect(process(job, { finalAttempt: true })).resolves.toBeUndefined();

		expect(checker.calls.check).toEqual([]);
		expect(await evaluationOf(responseId)).toEqual(stored);
		expect(notified).toEqual([{ sessionId: job.sessionId, questionId: job.questionId }]);
	});

	it("still checks an answer whose revision has no stored check", async () => {
		const { job, responseId } = await seed(null);
		const { process, checker } = processorOverUnavailableChecker();

		await process(job, { finalAttempt: true });

		expect(checker.calls.check).toHaveLength(1);
		expect(await evaluationOf(responseId)).toEqual({ status: "failed", reason: "unavailable" });
	});
});
