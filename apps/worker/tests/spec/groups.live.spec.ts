import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { and, asc, eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import {
	type Checker,
	createCheckerFacade,
	type CheckResult,
} from "@engageed/checkers";
import { createFakeChecker, type FakeChecker } from "@engageed/checkers/testing";
import {
	collections,
	databaseNow,
	participants,
	questions,
	questionVersions,
	responses,
	schema,
	sessionQuestions,
	sessions,
	users,
} from "@engageed/db";
import { type AnswerEvaluation, answerEvaluationSchema, type EvaluateJob } from "@engageed/shared";
import type { MathsExpressionCheckSettings } from "@engageed/plugin-maths-expression/server";
import { summariseGrouped } from "@engageed/plugin-sdk/maths";
import type { StackCheckSettings } from "@engageed/plugin-stack/server";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../../api/tests/support/services";
import { catalogColumns } from "../../../api/tests/support/catalog";
import { insertPinnedResponse, pinHead } from "../../../api/tests/support/pins";
import { evaluateSeamProblems, type EvaluateSeams, loadEvaluateSeams } from "../support/evaluate";
import { answerGroupsTable, type GroupingProcessorDeps, type StoredAnswerGroup } from "../support/groups";

// Acceptance tests for F12 "maths input", slice 4 (groups), criterion 6
// (ADR-013, "Groups"): the answer_groups table, and the evaluate job's
// processor seeding, joining and starting groups on a live Postgres, through
// a real checker facade over the fake checker from @engageed/checkers/testing.
// See tests/support/groups.ts for the names this slice adds.
//
// The maths types are not in the question-type unions until slice 6, so the
// worker's tally does not read groups yet: the tally is checked here by
// running the shared summariseGrouped over what the job stored. As in slice
// 3's spec, the questions, pins and responses are written with Drizzle as the
// API will write them. Uses the API's live-spec services and variables
// (TEST_DATABASE_URL, REQUIRE_TEST_SERVICES); skipped when Postgres does not
// answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("answer groups (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

/** Each checker call's time limit: long enough for the gates below to meet. */
const TIMEOUT_MS = 2000;

/** The time limit for the tests of a checker that hangs while grouping. */
const SHORT_TIMEOUT_MS = 100;

/** How long a gate waits for the other job before letting its own through. */
const GATE_WAIT_MS = 500;

const UNIQUE_VIOLATION = "23505";
const FOREIGN_KEY_VIOLATION = "23503";
const CHECK_VIOLATION = "23514";

/** The driver's error code under Drizzle's wrapper, or undefined when the write did not fail. */
async function failureCode(pending: PromiseLike<unknown>): Promise<unknown> {
	try {
		await pending;
		return undefined;
	} catch (error) {
		const cause = (error as { cause?: { code?: unknown } }).cause;
		const code = cause?.code ?? (error as { code?: unknown }).code;
		if (code === undefined) {
			// Not a refusal by Postgres, such as a table that does not exist yet.
			throw error;
		}
		return code;
	}
}

/**
 * A gate for `parties` callers: each waits until all have arrived, or until
 * GATE_WAIT_MS has passed, so a job that runs alone is held up but never
 * stuck. Used to make two jobs reach the same step together.
 */
function gate(parties: number): () => Promise<void> {
	let arrived = 0;
	let release = () => {};
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	const timer = setTimeout(() => release(), GATE_WAIT_MS);
	return async () => {
		arrived += 1;
		if (arrived >= parties) {
			clearTimeout(timer);
			release();
		}
		await released;
	};
}

describe.skipIf(!reachable)("answer groups against a live Postgres", () => {
	let testDatabase: { url: string; drop: () => Promise<void> };
	let pool: Pool;
	let db: NodePgDatabase<typeof schema>;
	let seams: EvaluateSeams;

	beforeAll(async () => {
		seams = await loadEvaluateSeams();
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
		// Everything else belongs to an instructor and goes with them.
		await db.delete(users);
	});

	type MathsSettings = MathsExpressionCheckSettings;
	type StackSettings = StackCheckSettings;
	/** The settings of each checked type these tests use; the checker contract itself no longer lists the types (ADR-015). */
	type SettingsByType = { "io.github.m-messer.engageed.maths-expression": MathsSettings; "io.github.m-messer.engageed.stack": StackSettings };
	/** The adapters a test builds the facade from, by type. */
	type CheckersByType = { [Type in keyof SettingsByType]?: Checker<SettingsByType[Type]> };

	/** The fake checker answering from tables: check results by exact LaTeX, and classes of equivalent answers. */
	function fake<Type extends keyof SettingsByType>(
		results: Record<string, CheckResult> = {},
		equivalentClasses: string[][] = [],
	): FakeChecker<SettingsByType[Type]> {
		return createFakeChecker<SettingsByType[Type]>({ mode: "answer", results, equivalentClasses });
	}

	/** A checker whose check is one fake's and whose equivalent is another's, so grouping can fail after a check that worked. */
	function split<Settings>(checks: Checker<Settings>, equivalents: Checker<Settings>): Checker<Settings> {
		return {
			check: (request, signal) => checks.check(request, signal),
			equivalent: (first, second, settings, signal) => equivalents.equivalent(first, second, settings, signal),
		};
	}

	/** The fake, with each check and each equivalent first waiting at the given gate. */
	function gated<Settings>(
		inner: FakeChecker<Settings>,
		gates: { check?: () => Promise<void>; equivalent?: () => Promise<void> },
	): Checker<Settings> {
		return {
			async check(request, signal) {
				await gates.check?.();
				return inner.check(request, signal);
			},
			async equivalent(first, second, settings, signal) {
				await gates.equivalent?.();
				return inner.equivalent(first, second, settings, signal);
			},
		};
	}

	function processorWith(
		checkers: CheckersByType,
		options: { maxAnswerGroups?: number; timeoutMs?: number } = {},
	) {
		const facade = createCheckerFacade({ checkers, timeoutMs: options.timeoutMs ?? TIMEOUT_MS, log: () => undefined });
		const deps: GroupingProcessorDeps = {
			database: db,
			facade,
			notifyResults: async () => undefined,
			log: () => undefined,
		};
		if (options.maxAnswerGroups !== undefined) {
			deps.maxAnswerGroups = options.maxAnswerGroups;
		}
		return seams.createEvaluateProcessor(deps);
	}

	type Room = { ownerId: string; collectionId: string; questionId: string; sessionId: string; versionId: string };

	/** A live session of a new collection whose one question, of the given type and content, is open and pinned. */
	async function seedRoom(type: string, content: unknown): Promise<Room> {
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
		return openSession({ ownerId, collectionId, questionId });
	}

	/** Starts a live session of the room's collection with its question open and pinned. */
	async function openSession(room: Pick<Room, "ownerId" | "collectionId" | "questionId">): Promise<Room> {
		const [{ id: sessionId }] = await db
			.insert(sessions)
			.values({
				ownerId: room.ownerId,
				collectionId: room.collectionId,
				joinCode: randomUUID().replace(/[^A-Z0-9]/gi, "").slice(0, 8).toUpperCase(),
				status: "live",
				startedAt: databaseNow(),
				currentQuestionId: room.questionId,
			})
			.returning({ id: sessions.id });
		await pinHead(db, sessionId, room.questionId);
		const [pin] = await db
			.select({ versionId: sessionQuestions.questionVersionId })
			.from(sessionQuestions)
			.where(and(eq(sessionQuestions.sessionId, sessionId), eq(sessionQuestions.questionId, room.questionId)));
		return { ...room, sessionId, versionId: pin.versionId };
	}

	/** Ends the room's session, so its collection can be run again. */
	async function endSession(room: Room) {
		await db
			.update(sessions)
			.set({ status: "ended", endedAt: databaseNow(), currentQuestionId: null })
			.where(eq(sessions.id, room.sessionId));
	}

	/** A new participant's answer at revision 1, as the API leaves a first answer; returns the response's id. */
	async function addAnswer(room: Room, answer: unknown): Promise<string> {
		const [{ id: participantId }] = await db
			.insert(participants)
			.values({ sessionId: room.sessionId, displayName: "Student" })
			.returning({ id: participants.id });
		const responseId = await insertPinnedResponse(db, { ...room, participantId, answer });
		await db.update(responses).set({ answerRevision: 1 }).where(eq(responses.id, responseId));
		return responseId;
	}

	const mathsAnswer = (latex: string) => ({ type: "io.github.m-messer.engageed.maths-expression", latex });
	const mathsRoom = (acceptedAnswers: string[]) => seedRoom("io.github.m-messer.engageed.maths-expression", { acceptedAnswers, maxGroups: 10 });
	const stackRoom = (teacherAnswer: string, answerTest = "AlgEquiv") =>
		seedRoom("io.github.m-messer.engageed.stack", { teacherAnswer, answerTest, maxGroups: 10 });

	/** A maths expression question accepting each of `acceptedAnswers`, answered with each of `latex`; returns the room and the responses. */
	async function seedMaths(acceptedAnswers: string[], ...latex: string[]) {
		const room = await mathsRoom(acceptedAnswers);
		const responseIds: string[] = [];
		for (const answer of latex) {
			responseIds.push(await addAnswer(room, mathsAnswer(answer)));
		}
		return { room, responseIds };
	}

	const jobFor = (room: Room, responseId: string, revision = 1): EvaluateJob => ({
		sessionId: room.sessionId,
		questionId: room.questionId,
		responseId,
		revision,
	});

	const firstAttempt = { finalAttempt: false };

	/** The stored check of a response. */
	async function evaluationOf(responseId: string): Promise<AnswerEvaluation | null> {
		const [row] = await db.select({ evaluation: responses.evaluation }).from(responses).where(eq(responses.id, responseId));
		return row.evaluation as AnswerEvaluation | null;
	}

	/** The stored check of a response, which must be an evaluated one. */
	async function evaluatedOf(responseId: string) {
		const evaluation = await evaluationOf(responseId);
		expect(answerEvaluationSchema.safeParse(evaluation).success, JSON.stringify(evaluation)).toBe(true);
		expect(evaluation?.status, JSON.stringify(evaluation)).toBe("evaluated");
		return evaluation as Extract<AnswerEvaluation, { status: "evaluated" }>;
	}

	/** The room's groups, in position order. */
	async function groupsOf(room: Pick<Room, "sessionId" | "questionId">): Promise<StoredAnswerGroup[]> {
		const table = answerGroupsTable();
		const rows = await db
			.select({
				id: table.id,
				sessionId: table.sessionId,
				collectionId: table.collectionId,
				questionId: table.questionId,
				questionVersionId: table.questionVersionId,
				position: table.position,
				canonical: table.canonical,
				correct: table.correct,
			})
			.from(table)
			.where(and(eq(table.sessionId, room.sessionId), eq(table.questionId, room.questionId)))
			.orderBy(asc(table.position));
		return rows as StoredAnswerGroup[];
	}

	/** Writes a group directly, as the worker would; returns its id. */
	async function insertGroup(room: Room, position: number, canonical: string, correct: boolean, versionId = room.versionId) {
		const table = answerGroupsTable();
		const [row] = await db
			.insert(table)
			.values({
				sessionId: room.sessionId,
				collectionId: room.collectionId,
				questionId: room.questionId,
				questionVersionId: versionId,
				position,
				canonical,
				correct,
			} as never)
			.returning({ id: table.id });
		return (row as { id: string }).id;
	}

	it("loads createEvaluateProcessor from src/evaluate", () => {
		expect(evaluateSeamProblems()).toEqual([]);
	});

	describe("the answer_groups table", () => {
		it("has uuid keys, the pinned version, a position, the representative answer as `canonical` (no `latex` column, ADR-015) and whether it is correct, none of them nullable", async () => {
			answerGroupsTable();
			const rows = await db
				.select({ column: catalogColumns.columnName, type: catalogColumns.dataType, nullable: catalogColumns.isNullable })
				.from(catalogColumns)
				.where(and(eq(catalogColumns.tableSchema, "public"), eq(catalogColumns.tableName, "answer_groups")))
				.orderBy(asc(catalogColumns.columnName));

			expect(rows).toEqual([
				{ column: "canonical", type: "text", nullable: "NO" },
				{ column: "collection_id", type: "uuid", nullable: "NO" },
				{ column: "correct", type: "boolean", nullable: "NO" },
				{ column: "created_at", type: "timestamp with time zone", nullable: "NO" },
				{ column: "id", type: "uuid", nullable: "NO" },
				{ column: "position", type: "integer", nullable: "NO" },
				{ column: "question_id", type: "uuid", nullable: "NO" },
				{ column: "question_version_id", type: "uuid", nullable: "NO" },
				{ column: "session_id", type: "uuid", nullable: "NO" },
			]);
		});

		it("is in the schema object the worker and the API build their Drizzle databases from", () => {
			expect((schema as Record<string, unknown>).answerGroups).toBe(answerGroupsTable());
		});

		it("refuses a second group at the same position of a question in a session, but not in another session of it", async () => {
			const first = await mathsRoom(["2(x+1)"]);
			await insertGroup(first, 0, "2(x+1)", true);

			expect(await failureCode(insertGroup(first, 0, "x^2", false))).toBe(UNIQUE_VIOLATION);

			await endSession(first);
			const second = await openSession(first);
			expect(await failureCode(insertGroup(second, 0, "2(x+1)", true))).toBeUndefined();
		});

		it("takes positions 0 to 49 only", async () => {
			const room = await mathsRoom(["2(x+1)"]);

			expect(await failureCode(insertGroup(room, -1, "a", false))).toBe(CHECK_VIOLATION);
			expect(await failureCode(insertGroup(room, 50, "b", false))).toBe(CHECK_VIOLATION);
			expect(await failureCode(insertGroup(room, 0, "c", false))).toBeUndefined();
			expect(await failureCode(insertGroup(room, 49, "d", false))).toBeUndefined();
		});

		it("refuses a group of a version the session does not pin", async () => {
			const room = await mathsRoom(["2(x+1)"]);
			const [head] = await db.select().from(questions).where(eq(questions.id, room.questionId));
			const [unpinned] = await db
				.insert(questionVersions)
				.values({
					questionId: room.questionId,
					collectionId: room.collectionId,
					type: head.type,
					prompt: head.prompt,
					content: head.content,
					number: 2,
				})
				.returning({ id: questionVersions.id });

			expect(await failureCode(insertGroup(room, 0, "2(x+1)", true, unpinned.id))).toBe(FOREIGN_KEY_VIOLATION);
		});

		it("deletes a session's groups with the session, and keeps another session's", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)"], "x^2");
			await insertGroup(room, 0, "2(x+1)", true);
			await insertGroup(room, 1, "x^2", false);
			const other = await mathsRoom(["y"]);
			await insertGroup(other, 0, "y", true);
			expect(responseIds).toHaveLength(1);

			await db.delete(sessions).where(eq(sessions.id, room.sessionId));

			expect(await db.$count(answerGroupsTable())).toBe(1);
			expect(await groupsOf(other)).toHaveLength(1);
		});
	});

	describe("seeding with the references", () => {
		it("seeds one correct group per accepted answer, in order, on the session's pinned version, at the first check of the question", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)", "2x+2", "2+2x"], "x^2");

			await processorWith({ "io.github.m-messer.engageed.maths-expression": fake<"io.github.m-messer.engageed.maths-expression">() })(jobFor(room, responseIds[0]), firstAttempt);

			const groups = await groupsOf(room);
			expect(groups.slice(0, 3)).toEqual([
				expect.objectContaining({ position: 0, canonical: "2(x+1)", correct: true }),
				expect.objectContaining({ position: 1, canonical: "2x+2", correct: true }),
				expect.objectContaining({ position: 2, canonical: "2+2x", correct: true }),
			]);
			for (const group of groups) {
				expect(group).toMatchObject({
					sessionId: room.sessionId,
					collectionId: room.collectionId,
					questionId: room.questionId,
					questionVersionId: room.versionId,
				});
			}
		});

		it("seeds the pinned version's accepted answers, not the head's edited since (ADR-010)", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)"], "x^2");
			await db
				.update(questions)
				.set({ content: { acceptedAnswers: ["y^2"], maxGroups: 10 } })
				.where(eq(questions.id, room.questionId));

			await processorWith({ "io.github.m-messer.engageed.maths-expression": fake<"io.github.m-messer.engageed.maths-expression">() })(jobFor(room, responseIds[0]), firstAttempt);

			expect((await groupsOf(room))[0]).toMatchObject({ position: 0, canonical: "2(x+1)", correct: true });
		});

		it("seeds a STACK question with its teacher answer alone, at position 0", async () => {
			const room = await stackRoom("(x-1)(x+1)", "FacForm");
			const responseId = await addAnswer(room, { type: "io.github.m-messer.engageed.stack", latex: "(x+1)(x-1)" });
			const stack = fake<"io.github.m-messer.engageed.stack">({ "(x+1)(x-1)": { correct: true } }, [["(x-1)(x+1)", "(x+1)(x-1)"]]);

			await processorWith({ "io.github.m-messer.engageed.stack": stack })(jobFor(room, responseId), firstAttempt);

			const groups = await groupsOf(room);
			expect(groups).toEqual([expect.objectContaining({ position: 0, canonical: "(x-1)(x+1)", correct: true })]);
			expect(await evaluatedOf(responseId)).toMatchObject({ correct: true, groupId: groups[0].id });
		});

		it("seeds once: later checks of the question in the session add no second set", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)", "2x+2"], "2x+2", "2(x+1)", "2 x+2");
			const processor = processorWith({
				"io.github.m-messer.engageed.maths-expression": fake<"io.github.m-messer.engageed.maths-expression">({ "2x+2": { correct: true }, "2(x+1)": { correct: true } }, [["2(x+1)", "2x+2"]]),
			});

			for (const responseId of responseIds) {
				await processor(jobFor(room, responseId), firstAttempt);
			}

			expect((await groupsOf(room)).map(({ position, canonical, correct }) => ({ position, canonical, correct }))).toEqual([
				{ position: 0, canonical: "2(x+1)", correct: true },
				{ position: 1, canonical: "2x+2", correct: true },
			]);
		});

		it("seeds exactly one set when the first two checks of a question run at the same time", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)", "2x+2"], "x+x+2", "2+2x");
			const inner = fake<"io.github.m-messer.engageed.maths-expression">(
				{ "x+x+2": { correct: true }, "2+2x": { correct: true } },
				[["2(x+1)", "2x+2", "x+x+2", "2+2x"]],
			);
			const processor = processorWith({ "io.github.m-messer.engageed.maths-expression": gated(inner, { check: gate(2) }) });

			const outcomes = await Promise.allSettled(responseIds.map((responseId) => processor(jobFor(room, responseId), firstAttempt)));

			expect(outcomes.map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
			const groups = await groupsOf(room);
			expect(groups.map(({ position, canonical }) => ({ position, canonical }))).toEqual([
				{ position: 0, canonical: "2(x+1)" },
				{ position: 1, canonical: "2x+2" },
			]);
			expect((await evaluatedOf(responseIds[0])).groupId).toBe(groups[0].id);
			expect((await evaluatedOf(responseIds[1])).groupId).toBe(groups[0].id);
		});
	});

	describe("joining a group", () => {
		it("joins the first group, by position, the answer is equivalent to, comparing the answer with each group's LaTeX in order", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)", "2x+2"], "x+x+2");
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ "x+x+2": { correct: true } }, [["2(x+1)", "2x+2", "x+x+2"]]);

			await processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(room, responseIds[0]), firstAttempt);

			const groups = await groupsOf(room);
			expect(groups).toHaveLength(2);
			expect(await evaluatedOf(responseIds[0])).toMatchObject({ correct: true, groupId: groups[0].id });
			expect(checker.calls.equivalent[0]).toEqual({ first: "x+x+2", second: "2(x+1)", settings: {} });
		});

		it("joins a later seeded group when it is equivalent to that one only", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)", "x^2"], "x \\cdot x");
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ "x \\cdot x": { correct: true } }, [["x^2", "x \\cdot x"]]);

			await processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(room, responseIds[0]), firstAttempt);

			const groups = await groupsOf(room);
			expect(groups).toHaveLength(2);
			expect(await evaluatedOf(responseIds[0])).toMatchObject({ correct: true, groupId: groups[1].id });
			expect(checker.calls.equivalent.map(({ first, second }) => [first, second])).toEqual([
				["x \\cdot x", "2(x+1)"],
				["x \\cdot x", "x^2"],
			]);
		});

		it("joins only a group whose correct is the check's, so an equivalent answer the check marks wrong starts its own group", async () => {
			// Under a STACK form test an answer can be equivalent to the teacher answer and still wrong.
			const { room, responseIds } = await seedMaths(["2(x+1)"], "x+x+2");
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ "x+x+2": { correct: false } }, [["2(x+1)", "x+x+2"]]);

			await processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(room, responseIds[0]), firstAttempt);

			const groups = await groupsOf(room);
			expect(groups).toHaveLength(2);
			expect(groups[1]).toMatchObject({ position: 1, canonical: "x+x+2", correct: false });
			expect(await evaluatedOf(responseIds[0])).toMatchObject({ correct: false, groupId: groups[1].id });
			expect(checker.calls.equivalent).toEqual([]);
		});

		it("compares STACK answers under the question's own settings", async () => {
			const room = await stackRoom("(x-1)(x+1)", "FacForm");
			const responseId = await addAnswer(room, { type: "io.github.m-messer.engageed.stack", latex: "(x+1)(x-1)" });
			const stack = fake<"io.github.m-messer.engageed.stack">({ "(x+1)(x-1)": { correct: true } }, [["(x-1)(x+1)", "(x+1)(x-1)"]]);

			await processorWith({ "io.github.m-messer.engageed.stack": stack })(jobFor(room, responseId), firstAttempt);

			expect(stack.calls.equivalent[0]).toEqual({ first: "(x+1)(x-1)", second: "(x-1)(x+1)", settings: { answerTest: "FacForm" } });
			expect((await evaluatedOf(responseId)).groupId).toBe((await groupsOf(room))[0]?.id);
		});
	});

	describe("starting a group", () => {
		it("starts a group at the next position, with the answer's LaTeX and its check's correct, when it is equivalent to none", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)", "2x+2"], "x^2");
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ "x^2": { correct: false } }, [["2(x+1)", "2x+2"]]);

			await processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(room, responseIds[0]), firstAttempt);

			const groups = await groupsOf(room);
			expect(groups).toHaveLength(3);
			expect(groups[2]).toMatchObject({ position: 2, canonical: "x^2", correct: false, questionVersionId: room.versionId });
			expect(await evaluatedOf(responseIds[0])).toMatchObject({ correct: false, groupId: groups[2].id });
		});

		it("starts a correct group for an answer the check judges correct that is equivalent to no seeded group", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)"], "2\\left(x+1\\right)");
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ "2\\left(x+1\\right)": { correct: true } });

			await processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(room, responseIds[0]), firstAttempt);

			const groups = await groupsOf(room);
			expect(groups[1]).toMatchObject({ position: 1, canonical: "2\\left(x+1\\right)", correct: true });
			expect(await evaluatedOf(responseIds[0])).toMatchObject({ correct: true, groupId: groups[1].id });
		});

		it("puts a later answer equivalent to a student's group in that group, not a new one", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)"], "x^2", "x \\cdot x");
			const processor = processorWith({ "io.github.m-messer.engageed.maths-expression": fake<"io.github.m-messer.engageed.maths-expression">({}, [["x^2", "x \\cdot x"]]) });

			await processor(jobFor(room, responseIds[0]), firstAttempt);
			await processor(jobFor(room, responseIds[1]), firstAttempt);

			const groups = await groupsOf(room);
			expect(groups).toHaveLength(2);
			expect((await evaluatedOf(responseIds[0])).groupId).toBe(groups[1].id);
			expect((await evaluatedOf(responseIds[1])).groupId).toBe(groups[1].id);
		});

		it("finds the group a first attempt started when the same job runs again, starting no second one", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)"], "x^2");
			const processor = processorWith({ "io.github.m-messer.engageed.maths-expression": fake<"io.github.m-messer.engageed.maths-expression">() });

			await processor(jobFor(room, responseIds[0]), firstAttempt);
			await processor(jobFor(room, responseIds[0]), firstAttempt);

			const groups = await groupsOf(room);
			expect(groups.map(({ position, canonical }) => ({ position, canonical }))).toEqual([
				{ position: 0, canonical: "2(x+1)" },
				{ position: 1, canonical: "x^2" },
			]);
			expect((await evaluatedOf(responseIds[0])).groupId).toBe(groups[1].id);
		});

		it("ends in one group when two equivalent new answers are grouped at the same time", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)"], "x^2", "x \\cdot x");
			const inner = fake<"io.github.m-messer.engageed.maths-expression">({}, [["x^2", "x \\cdot x"]]);
			// Both jobs compare with the seed before either starts a group.
			const processor = processorWith({ "io.github.m-messer.engageed.maths-expression": gated(inner, { equivalent: gate(2) }) });

			const outcomes = await Promise.allSettled(responseIds.map((responseId) => processor(jobFor(room, responseId), firstAttempt)));

			expect(outcomes.map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
			const groups = await groupsOf(room);
			expect(groups).toHaveLength(2);
			expect(groups[1]).toMatchObject({ position: 1, correct: false });
			expect(["x^2", "x \\cdot x"]).toContain(groups[1].canonical);
			expect((await evaluatedOf(responseIds[0])).groupId).toBe(groups[1].id);
			expect((await evaluatedOf(responseIds[1])).groupId).toBe(groups[1].id);
		});

		it("starts two groups when two answers that are not equivalent are grouped at the same time", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)"], "x^2", "x^3");
			const processor = processorWith({ "io.github.m-messer.engageed.maths-expression": gated(fake<"io.github.m-messer.engageed.maths-expression">(), { equivalent: gate(2) }) });

			await Promise.allSettled(responseIds.map((responseId) => processor(jobFor(room, responseId), firstAttempt)));

			const groups = await groupsOf(room);
			expect(groups.map(({ position }) => position)).toEqual([0, 1, 2]);
			expect(new Set(groups.slice(1).map(({ canonical }) => canonical))).toEqual(new Set(["x^2", "x^3"]));
			const byCanonical = new Map(groups.map((group) => [group.canonical, group.id]));
			expect((await evaluatedOf(responseIds[0])).groupId).toBe(byCanonical.get("x^2"));
			expect((await evaluatedOf(responseIds[1])).groupId).toBe(byCanonical.get("x^3"));
		});
	});

	describe("the fast path for an identical answer", () => {
		it("copies the group, verdict and LaTeX of an evaluated answer with the same LaTeX, ignoring whitespace, without calling the checker", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)"], "2x+2", "2x + 2");
			const groupId = await insertGroup(room, 0, "2(x+1)", true);
			const copied: AnswerEvaluation = { status: "evaluated", correct: true, groupId, canonical: "2x+2" };
			await db.update(responses).set({ evaluation: copied }).where(eq(responses.id, responseIds[0]));
			const checker = fake<"io.github.m-messer.engageed.maths-expression">();

			await processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(room, responseIds[1]), firstAttempt);

			expect(checker.calls).toEqual({ check: [], equivalent: [], preview: [] });
			expect(await evaluationOf(responseIds[1])).toEqual(copied);
		});

		it.each(["timeout", "rejected"] as const)(
			"copies an identical answer whose check failed with %s, which the same LaTeX would do again, without calling the checker",
			async (reason) => {
				const { room, responseIds } = await seedMaths(["2(x+1)"], "\\frac{1}{0}", "\\frac{1}{0}");
				await db
					.update(responses)
					.set({ evaluation: { status: "failed", reason } })
					.where(eq(responses.id, responseIds[0]));
				const checker = fake<"io.github.m-messer.engageed.maths-expression">();

				await processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(room, responseIds[1]), firstAttempt);

				expect(checker.calls).toEqual({ check: [], equivalent: [], preview: [] });
				expect(await evaluationOf(responseIds[1])).toEqual({ status: "failed", reason });
			},
		);

		it("does not copy an identical answer whose checker was unavailable: it checks the answer", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)"], "2x+2", "2x+2");
			await db
				.update(responses)
				.set({ evaluation: { status: "failed", reason: "unavailable" } })
				.where(eq(responses.id, responseIds[0]));
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ "2x+2": { correct: true } }, [["2(x+1)", "2x+2"]]);

			await processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(room, responseIds[1]), firstAttempt);

			expect(checker.calls.check).toHaveLength(1);
			const [seed] = await groupsOf(room);
			expect(await evaluatedOf(responseIds[1])).toMatchObject({ correct: true, groupId: seed.id });
		});

		it("does not copy an identical answer from another session of the question", async () => {
			const first = await mathsRoom(["2(x+1)"]);
			const earlier = await addAnswer(first, mathsAnswer("x^2"));
			const firstGroup = await insertGroup(first, 0, "2(x+1)", true);
			await db
				.update(responses)
				.set({ evaluation: { status: "evaluated", correct: true, groupId: firstGroup, canonical: "x^2" } })
				.where(eq(responses.id, earlier));
			await endSession(first);
			const second = await openSession(first);
			const later = await addAnswer(second, mathsAnswer("x^2"));
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ "x^2": { correct: false } });

			await processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(second, later), firstAttempt);

			expect(checker.calls.check).toHaveLength(1);
			const groups = await groupsOf(second);
			expect(groups.map(({ canonical }) => canonical)).toEqual(["2(x+1)", "x^2"]);
			expect(await evaluatedOf(later)).toMatchObject({ correct: false, groupId: groups[1].id });
		});
	});

	describe("the cap on groups, and Other", () => {
		it("evaluates an answer equivalent to no group once the cap is reached as Other, keeping its verdict and starting no group", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)"], "x^2", "2+2x+0");
			const checker = fake<"io.github.m-messer.engageed.maths-expression">({ "2+2x+0": { correct: true, canonical: "2+2x" } });
			const processor = processorWith({ "io.github.m-messer.engageed.maths-expression": checker }, { maxAnswerGroups: 2 });

			await processor(jobFor(room, responseIds[0]), firstAttempt);
			await processor(jobFor(room, responseIds[1]), firstAttempt);

			const groups = await groupsOf(room);
			expect(groups.map(({ canonical }) => canonical)).toEqual(["2(x+1)", "x^2"]);
			expect((await evaluatedOf(responseIds[0])).groupId).toBe(groups[1].id);
			expect(await evaluationOf(responseIds[1])).toEqual({ status: "evaluated", correct: true, groupId: null, canonical: "2+2x" });
		});

		it("still puts an answer equivalent to an existing group in it once the cap is reached", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)"], "x^2", "x \\cdot x");
			const processor = processorWith(
				{ "io.github.m-messer.engageed.maths-expression": fake<"io.github.m-messer.engageed.maths-expression">({}, [["x^2", "x \\cdot x"]]) },
				{ maxAnswerGroups: 2 },
			);

			await processor(jobFor(room, responseIds[0]), firstAttempt);
			await processor(jobFor(room, responseIds[1]), firstAttempt);

			const groups = await groupsOf(room);
			expect(groups).toHaveLength(2);
			expect((await evaluatedOf(responseIds[1])).groupId).toBe(groups[1].id);
		});

		it("counts the seeds towards the cap", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)", "2x+2"], "x^2");

			await processorWith({ "io.github.m-messer.engageed.maths-expression": fake<"io.github.m-messer.engageed.maths-expression">() }, { maxAnswerGroups: 2 })(
				jobFor(room, responseIds[0]),
				firstAttempt,
			);

			expect((await groupsOf(room)).map(({ canonical }) => canonical)).toEqual(["2(x+1)", "2x+2"]);
			expect(await evaluatedOf(responseIds[0])).toMatchObject({ correct: false, groupId: null });
		});

		it("caps at MAX_ANSWER_GROUPS (50) groups when no cap is given", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)"], "x^99");
			await insertGroup(room, 0, "2(x+1)", true);
			for (let position = 1; position < 50; position++) {
				await insertGroup(room, position, `x^{${position}}`, false);
			}
			const checker = fake<"io.github.m-messer.engageed.maths-expression">();

			await processorWith({ "io.github.m-messer.engageed.maths-expression": checker })(jobFor(room, responseIds[0]), firstAttempt);

			expect(await groupsOf(room)).toHaveLength(50);
			// Every group but the correct seed, the only ones a wrong answer could join.
			expect(checker.calls.equivalent).toHaveLength(49);
			expect(await evaluatedOf(responseIds[0])).toMatchObject({ correct: false, groupId: null });
		});
	});

	describe("a checker that fails while grouping", () => {
		it("keeps the check's verdict and counts the answer as Other when comparing times out, starting no group", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)"], "2x+2");
			const answers = fake<"io.github.m-messer.engageed.maths-expression">({ "2x+2": { correct: true } });
			const hangs = createFakeChecker<MathsSettings>({ mode: "hang" });

			await processorWith({ "io.github.m-messer.engageed.maths-expression": split(answers, hangs) }, { timeoutMs: SHORT_TIMEOUT_MS })(
				jobFor(room, responseIds[0]),
				firstAttempt,
			);

			expect(hangs.calls.equivalent.length).toBeGreaterThan(0);
			expect((await groupsOf(room)).map(({ canonical }) => canonical)).toEqual(["2(x+1)"]);
			expect(await evaluationOf(responseIds[0])).toEqual({ status: "evaluated", correct: true, groupId: null, canonical: null });
		});

		it("keeps the check's verdict and counts the answer as Other when the checker is unavailable for comparing on the last attempt", async () => {
			const room = await stackRoom("(x-1)(x+1)");
			const responseId = await addAnswer(room, { type: "io.github.m-messer.engageed.stack", latex: "x^2-1" });
			const answers = fake<"io.github.m-messer.engageed.stack">({ "x^2-1": { correct: true } });
			const fails = createFakeChecker<StackSettings>({ mode: "fail" });

			await processorWith({ "io.github.m-messer.engageed.stack": split(answers, fails) })(jobFor(room, responseId), { finalAttempt: true });

			expect(fails.calls.equivalent.length).toBeGreaterThan(0);
			expect((await groupsOf(room)).map(({ canonical }) => canonical)).toEqual(["(x-1)(x+1)"]);
			expect(await evaluationOf(responseId)).toEqual({ status: "evaluated", correct: true, groupId: null, canonical: null });
		});
	});

	describe("the tally of what was stored", () => {
		it("counts each answer in its group, Other or checking when the stored checks and groups are summarised", async () => {
			const { room, responseIds } = await seedMaths(["2(x+1)"], "2x+2", "x^2", "x \\cdot x", "y", "2x+2");
			const checker = fake<"io.github.m-messer.engageed.maths-expression">(
				{ "2x+2": { correct: true } },
				[["2(x+1)", "2x+2"], ["x^2", "x \\cdot x"]],
			);
			const processor = processorWith({ "io.github.m-messer.engageed.maths-expression": checker }, { maxAnswerGroups: 2 });
			// The last answer is left unchecked.
			for (const responseId of responseIds.slice(0, 4)) {
				await processor(jobFor(room, responseId), firstAttempt);
			}

			const groups = await groupsOf(room);
			const stored = await db
				.select({ answer: responses.answer, evaluation: responses.evaluation })
				.from(responses)
				.where(eq(responses.sessionId, room.sessionId));
			const summary = summariseGrouped(
				stored.map((row) => ({ answer: row.answer, evaluation: row.evaluation as AnswerEvaluation | null })),
				groups.map(({ id, position, canonical, correct }) => ({ id, position, canonical, correct })),
			);

			expect(summary).toEqual({
				groups: [
					{ id: groups[1].id, latex: "x^2", count: 2, correct: false },
					{ id: groups[0].id, latex: "2(x+1)", count: 1, correct: true },
				],
				otherCount: 1,
				checkingCount: 1,
				uncheckedCount: 0,
			});
		});
	});

	it("makes no groups for a question type without a checker, such as multiple choice", async () => {
		const optionId = randomUUID();
		const room = await seedRoom("io.github.m-messer.engageed.mcq", { allowMultiple: false, options: [{ id: optionId, text: "A", correct: true }] });
		const responseId = await addAnswer(room, { type: "io.github.m-messer.engageed.mcq", optionIds: [optionId] });

		await processorWith({ "io.github.m-messer.engageed.maths-expression": fake<"io.github.m-messer.engageed.maths-expression">() })(jobFor(room, responseId), { finalAttempt: true }).catch(
			() => undefined,
		);

		expect(await groupsOf(room)).toEqual([]);
		expect(await evaluationOf(responseId)).toBeNull();
	});
});
