import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { responses, schema, users } from "@engageed/db";
import { SHORT_TYPE } from "@engageed/plugin-sdk/testing";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../../api/tests/support/services";
import { seedPinnedQuestion } from "../support/pinned";
import { createResultsDatabase } from "../../src/results";

// The worker's results read gives a question's answers oldest first, and
// answers stored at the same instant by id, so a summariser that keeps the
// first spelling of equal answers tallies them the same way on every push,
// and the same way as the API's results read, which orders them alike.
//
// Postgres only; skipped when it does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("the results read's order (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

describe.skipIf(!reachable)("the results read's order against a live Postgres", () => {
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

	it("orders answers by when they were stored, then by id", async () => {
		const texts = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth"];
		const seeded = await seedPinnedQuestion(db, {
			type: SHORT_TYPE,
			contentVersion: 1,
			content: { answer: "Paris" },
			answers: texts.map((text) => ({ type: SHORT_TYPE, text })),
		});
		const textById = new Map(seeded.responseIds.map((responseId, index) => [responseId, texts[index]]));
		const byIdDescending = [...seeded.responseIds].sort().reverse();
		const sameInstant = new Date("2026-01-01T12:00:00.000Z");
		// Rewritten from the highest id down, so the rows lie on disk against
		// id order, and the last one rewritten is stored a minute before the rest.
		const earliest = byIdDescending[byIdDescending.length - 1 - 3];
		for (const responseId of byIdDescending.filter((candidate) => candidate !== earliest)) {
			await db.update(responses).set({ createdAt: sameInstant }).where(eq(responses.id, responseId));
		}
		await db
			.update(responses)
			.set({ createdAt: new Date(sameInstant.getTime() - 60_000) })
			.where(eq(responses.id, earliest));

		const entries = await createResultsDatabase(pool).entries(seeded.sessionId, seeded.questionId);

		const expectedIds = [earliest, ...[...seeded.responseIds].sort().filter((candidate) => candidate !== earliest)];
		expect(entries.map((entry) => (entry.answer as { text: string }).text)).toEqual(
			expectedIds.map((responseId) => textById.get(responseId)),
		);
	});
});
