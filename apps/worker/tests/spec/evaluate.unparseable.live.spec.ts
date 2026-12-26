import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { createCheckerFacade } from "@engageed/checkers";
import { createFakeChecker } from "@engageed/checkers/testing";
import { collections, databaseNow, participants, questions, responses, schema, sessions, users } from "@engageed/db";
import type { EvaluateJob } from "@engageed/shared";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../../api/tests/support/services";
import { insertPinnedResponse, pinHead } from "../../../api/tests/support/pins";
import { createEvaluateProcessor } from "../../src/evaluate";

// A stored answer or question of a checked type that no longer parses is
// stored as failed/rejected, so it shows as "could not check" rather than
// checking for ever (ADR-013). On a live Postgres; skipped when it does not
// answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("unparseable answer checks (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

describe.skipIf(!reachable)("a check of something that no longer parses, against a live Postgres", () => {
	let database: { url: string; drop: () => Promise<void> };
	let pool: Pool;
	let db: NodePgDatabase<typeof schema>;
	let notified: { sessionId: string; questionId: string }[];
	const logged: string[] = [];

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
		logged.length = 0;
		await db.delete(users);
	});

	/** A live session whose one maths expression question has the given content, answered once with `answer` at revision 1. */
	async function seed(content: unknown, answer: unknown) {
		const [{ id: ownerId }] = await db
			.insert(users)
			.values({ oidcIssuer: "https://idp.example.test", oidcSubject: randomUUID(), email: `${randomUUID()}@example.org`, displayName: "Ada" })
			.returning({ id: users.id });
		const [{ id: collectionId }] = await db.insert(collections).values({ ownerId, title: "Calculus" }).returning({ id: collections.id });
		const [{ id: questionId }] = await db
			.insert(questions)
			.values({ collectionId, type: "io.github.m-messer.engageed.maths-expression", position: 0, prompt: "Simplify", content })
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
		const responseId = await insertPinnedResponse(db, { sessionId, collectionId, participantId, questionId, answer });
		await db.update(responses).set({ answerRevision: 1 }).where(eq(responses.id, responseId));
		const job: EvaluateJob = { sessionId, questionId, responseId, revision: 1 };
		return { job, responseId };
	}

	function processor() {
		const checker = createFakeChecker<Record<never, never>>({ mode: "answer" });
		const facade = createCheckerFacade({ checkers: { "io.github.m-messer.engageed.maths-expression": checker }, timeoutMs: 100, log: () => undefined });
		const process = createEvaluateProcessor({
			database: db,
			facade,
			notifyResults: async (sessionId, questionId) => {
				notified.push({ sessionId, questionId });
			},
			log: (message) => logged.push(message),
		});
		return { process, checker };
	}

	async function storedOf(responseId: string) {
		const [row] = await db
			.select({ evaluation: responses.evaluation, revision: responses.answerRevision })
			.from(responses)
			.where(eq(responses.id, responseId));
		return row;
	}

	const goodContent = { acceptedAnswers: ["2(x+1)"], maxGroups: 10 };
	const unreadableLatex = "x".repeat(501);

	it("stores an answer that no longer parses as failed/rejected without calling the checker, queues one tally and never logs the answer", async () => {
		const { job, responseId } = await seed(goodContent, { type: "io.github.m-messer.engageed.maths-expression", latex: unreadableLatex });
		const { process, checker } = processor();

		await expect(process(job, { finalAttempt: false })).resolves.toBeUndefined();

		expect(checker.calls.check).toEqual([]);
		expect(await storedOf(responseId)).toEqual({ evaluation: { status: "failed", reason: "rejected" }, revision: 1 });
		expect(notified).toEqual([{ sessionId: job.sessionId, questionId: job.questionId }]);
		expect(logged.join("\n")).not.toContain(unreadableLatex);
	});

	it("stores an answer to a question whose stored content no longer parses as failed/rejected", async () => {
		const { job, responseId } = await seed({ acceptedAnswers: [], maxGroups: 10 }, { type: "io.github.m-messer.engageed.maths-expression", latex: "2x+2" });
		const { process, checker } = processor();

		await process(job, { finalAttempt: false });

		expect(checker.calls.check).toEqual([]);
		expect((await storedOf(responseId)).evaluation).toEqual({ status: "failed", reason: "rejected" });
		expect(notified).toHaveLength(1);
	});

	it("leaves a newer answer alone: the rejection is conditional on the revision too", async () => {
		const { job, responseId } = await seed(goodContent, { type: "io.github.m-messer.engageed.maths-expression", latex: unreadableLatex });
		await db.update(responses).set({ answerRevision: 2 }).where(eq(responses.id, responseId));
		const { process } = processor();

		await process(job, { finalAttempt: false });

		expect(await storedOf(responseId)).toEqual({ evaluation: null, revision: 2 });
		expect(notified).toEqual([]);
	});
});
