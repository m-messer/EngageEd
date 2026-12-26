import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { questions, questionVersions, schema, users } from "@engageed/db";
import { createQuestionRegistry } from "@engageed/plugin-sdk";
import { SHORT_TYPE, shortPlugin } from "@engageed/plugin-sdk/testing";
import { mcqServerPlugin } from "@engageed/plugins";
import { sessionInstructorRoom } from "@engageed/shared";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../../api/tests/support/services";
import { seedPinnedQuestion } from "../support/pinned";
import { createResultsDatabase, createResultsProcessor, type ResultsCounters } from "../../src/results";

// F14 "freeze plugin contract v1", worker slice, criterion W2 (ADR-015),
// against a live Postgres: the results read returns the pinned version's
// content version beside its type and content, and a version pinned at an
// older content version is tallied upgraded, with the head left alone.
//
// Postgres only; skipped when it does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("results through the registry (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

describe.skipIf(!reachable)("results through the registry against a live Postgres", () => {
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

	const registry = createQuestionRegistry([mcqServerPlugin, shortPlugin]);

	it("reads the pinned version's content version, not the head's", async () => {
		const seeded = await seedPinnedQuestion(db, {
			type: SHORT_TYPE,
			contentVersion: 1,
			content: { answer: "Paris" },
			answers: [],
		});
		// The head moves on: edited at version 2 after the session pinned version 1.
		await db.update(questions).set({ contentVersion: 2, content: { answers: ["Lyon"] } }).where(eq(questions.id, seeded.questionId));

		expect(await createResultsDatabase(pool).question(seeded.sessionId, seeded.questionId)).toEqual({
			type: SHORT_TYPE,
			contentVersion: 1,
			content: { answer: "Paris" },
		});
		const [version] = await db.select({ contentVersion: questionVersions.contentVersion }).from(questionVersions).where(eq(questionVersions.id, seeded.questionVersionId));
		expect(version.contentVersion).toBe(1);
	});

	it("tallies a pinned version 1 question upgraded, from the stored answers", async () => {
		const seeded = await seedPinnedQuestion(db, {
			type: SHORT_TYPE,
			contentVersion: 1,
			content: { answer: "Paris" },
			answers: [{ type: SHORT_TYPE, text: "Paris" }, { type: SHORT_TYPE, text: "paris" }, { type: SHORT_TYPE, text: "Lyon" }],
		});
		const counters: ResultsCounters = {
			done: vi.fn(async () => 0),
			seq: vi.fn(async () => 1),
			markDone: vi.fn(async () => undefined),
			resetDone: vi.fn(async () => undefined),
		};
		const emit = vi.fn();
		const process = createResultsProcessor({
			db: createResultsDatabase(pool),
			counters,
			emit,
			log: () => undefined,
			registry,
		} as Parameters<typeof createResultsProcessor>[0]);

		await process({ sessionId: seeded.sessionId, questionId: seeded.questionId, seq: 1 });

		expect(emit).toHaveBeenCalledTimes(1);
		const [room, event, results] = emit.mock.calls[0] as [string, string, { answers: { text: string; count: number }[] }];
		expect(room).toBe(sessionInstructorRoom(seeded.sessionId));
		expect(event).toBe("session:results");
		expect(results).toMatchObject({ type: SHORT_TYPE, responseCount: 3, version: 1 });
		expect([...results.answers].sort((first, second) => second.count - first.count)).toEqual([
			{ text: "Paris", count: 2 },
			{ text: "Lyon", count: 1 },
		]);
		expect(counters.markDone).toHaveBeenCalledWith(seeded.sessionId, seeded.questionId, 1);
		// Reading upgraded never rewrites what is stored.
		const [stored] = await db.select({ content: questionVersions.content }).from(questionVersions).where(eq(questionVersions.id, seeded.questionVersionId));
		expect(stored.content).toEqual({ answer: "Paris" });
	});

	it("pushes nothing for a pinned question of a type no plugin installs", async () => {
		const seeded = await seedPinnedQuestion(db, {
			type: randomUUID(),
			contentVersion: 1,
			content: {},
			answers: [{ type: "gone" }],
		});
		const counters: ResultsCounters = {
			done: vi.fn(async () => 0),
			seq: vi.fn(async () => 1),
			markDone: vi.fn(async () => undefined),
			resetDone: vi.fn(async () => undefined),
		};
		const emit = vi.fn();
		const log = vi.fn();
		const process = createResultsProcessor({ db: createResultsDatabase(pool), counters, emit, log, registry } as Parameters<
			typeof createResultsProcessor
		>[0]);

		await process({ sessionId: seeded.sessionId, questionId: seeded.questionId, seq: 1 });

		expect(emit).not.toHaveBeenCalled();
		expect(counters.markDone).not.toHaveBeenCalled();
		expect(log).toHaveBeenCalledWith(expect.stringMatching(/not installed; job skipped$/));
	});
});
