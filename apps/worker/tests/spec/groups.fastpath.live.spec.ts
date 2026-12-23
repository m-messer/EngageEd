import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { collections, databaseNow, participants, questions, responses, schema, sessions, users } from "@engageed/db";
import type { AnswerEvaluation } from "@engageed/shared";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../../api/tests/support/services";
import { insertPinnedResponse, pinHead } from "../../../api/tests/support/pins";
import { identicalEvaluation } from "../../src/groups";

// Which stored check of an identical answer the fast path copies, when there
// is more than one to choose from (ADR-013). On a live Postgres; skipped when
// it does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("the fast path's choice (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

describe.skipIf(!reachable)("the fast path's choice, against a live Postgres", () => {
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

	/** A live session of one maths question, answered `2x+2` once per stored check, in order, and once more unchecked. */
	async function seed(evaluations: AnswerEvaluation[]) {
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
		let responseId = "";
		for (const [index, evaluation] of [...evaluations, null].entries()) {
			const [{ id: participantId }] = await db
				.insert(participants)
				.values({ sessionId, displayName: `Student ${index}` })
				.returning({ id: participants.id });
			const answer = { type: "io.github.m-messer.engageed.maths-expression", latex: "2x+2" };
			responseId = await insertPinnedResponse(db, { sessionId, collectionId, participantId, questionId, answer });
			await db.update(responses).set({ answerRevision: 1, evaluation }).where(eq(responses.id, responseId));
		}
		return { responseId, sessionId, questionId };
	}

	const latexOf = (answer: unknown) => (answer as { latex: string }).latex;

	it("prefers an evaluated check to a timed-out one stored earlier", async () => {
		const evaluated: AnswerEvaluation = { status: "evaluated", correct: true, groupId: null, canonical: "2x+2" };
		const answered = await seed([{ status: "failed", reason: "timeout" }, evaluated]);

		expect(await identicalEvaluation(db, answered, "2x+2", latexOf)).toEqual(evaluated);
	});

	it("copies nothing when the only identical answer found its checker unavailable", async () => {
		const answered = await seed([{ status: "failed", reason: "unavailable" }]);

		expect(await identicalEvaluation(db, answered, "2x+2", latexOf)).toBeUndefined();
	});
});
