import { randomBytes, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { and, asc, eq, getTableName, inArray, like, ne } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { readMigrationFiles } from "drizzle-orm/migrator";
import {
	answerGroups,
	collections,
	databaseNow,
	MIGRATIONS_FOLDER,
	participants,
	questions,
	questionVersions,
	responses,
	schema,
	sessionQuestions,
	sessions,
	users,
} from "@engageed/db";
import { type AnyPgColumn, boolean, integer, jsonb, type PgTable, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { runMigrations } from "../../../src/db/migrate";
import { driverError } from "../../../src/services/pg-errors";
import { appliedMigrations, catalogColumns, catalogTables } from "../../support/catalog";
import { insertPinnedResponse } from "../../support/pins";
import {
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../support/services";

// Integration test: needs a Postgres it may create databases on. It uses
// TEST_DATABASE_URL if set; otherwise DATABASE_URL or the compose default,
// but only when that points at localhost, because every run creates and
// drops throwaway databases on that server (it never touches the database
// named in the URL). Without a usable server the suite is skipped, unless
// REQUIRE_TEST_SERVICES=1 (`npm run test:integration`), which fails instead.
const resolved = resolveTestDatabaseUrl();
const serverUrl = resolved.url ?? "";
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

async function onServer<T>(run: (client: Client) => Promise<T>): Promise<T> {
	const client = new Client({ connectionString: serverUrl });
	await client.connect();
	try {
		return await run(client);
	} finally {
		await client.end();
	}
}

async function createDatabase(): Promise<{ name: string; url: string }> {
	const name = `engageed_test_${randomBytes(6).toString("hex")}`;
	// Creating a database has no Drizzle builder, and runs outside any database of ours.
	await onServer((client) => client.query(`create database ${name}`));
	const url = new URL(serverUrl);
	url.pathname = `/${name}`;
	return { name, url: url.toString() };
}

async function dropDatabase(name: string): Promise<void> {
	// Dropping a database has no Drizzle builder either.
	await onServer((client) => client.query(`drop database if exists ${name} with (force)`));
}

const UNIQUE_VIOLATION = "23505";
const FOREIGN_KEY_VIOLATION = "23503";
const CHECK_VIOLATION = "23514";

describe("resolveTestDatabaseUrl", () => {
	it("uses TEST_DATABASE_URL as given, wherever it points", () => {
		const url = "postgres://ci:ci@db.ci.internal:5432/ci";

		expect(resolveTestDatabaseUrl({ TEST_DATABASE_URL: url })).toEqual({ url });
	});

	it("falls back to a DATABASE_URL on this machine", () => {
		for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
			const url = `postgres://u:p@${host}:5432/app`;
			expect(resolveTestDatabaseUrl({ DATABASE_URL: url })).toEqual({ url });
		}
	});

	it("falls back to the compose default when nothing is set", () => {
		expect(resolveTestDatabaseUrl({})).toEqual({
			url: "postgres://engageed:engageed@localhost:5432/engageed",
		});
	});

	it("refuses a DATABASE_URL on another host", () => {
		const resolved = resolveTestDatabaseUrl({
			DATABASE_URL: "postgres://app:hunter2@db.prod.internal:5432/app",
		});

		expect(resolved.url).toBeUndefined();
		expect(resolved).toMatchObject({ reason: expect.stringContaining("db.prod.internal") });
		expect(JSON.stringify(resolved)).not.toContain("hunter2");
	});
});

describe.runIf(servicesRequired && !reachable)("migrations (database required)", () => {
	it("can reach the test database", () => {
		expect.fail(
			resolved.url === undefined
				? `REQUIRE_TEST_SERVICES=1 but ${resolved.reason}`
				: "REQUIRE_TEST_SERVICES=1 but no Postgres answered at the configured URL",
		);
	});
});

describe.skipIf(!reachable)("migrations", () => {
	let database: { name: string; url: string };
	let pool: Pool;
	let db: NodePgDatabase<typeof schema>;

	/** Awaits a Drizzle query and, if it fails, rethrows the driver's error that Drizzle wrapped, with its code and constraint. */
	async function withDriverError<Result>(pending: PromiseLike<Result>): Promise<Result> {
		try {
			return await pending;
		} catch (error) {
			throw driverError(error);
		}
	}

	/** The id of the one row an insert returned. */
	async function insertedId(pending: PromiseLike<{ id: string }[]>): Promise<string> {
		const [row] = await withDriverError(pending);
		return row.id;
	}

	async function count(table: PgTable): Promise<number> {
		return db.$count(table);
	}

	const addUser = (email: string, subject: string = randomUUID(), issuer = "https://idp.example.test") =>
		insertedId(
			db
				.insert(users)
				.values({ oidcIssuer: issuer, oidcSubject: subject, email, displayName: "Name" })
				.returning({ id: users.id }),
		);
	const addCollection = (ownerId: string, title = "Week 1") =>
		insertedId(db.insert(collections).values({ ownerId, title }).returning({ id: collections.id }));
	const addQuestion = (collectionId: string, position = 0) =>
		insertedId(
			db
				.insert(questions)
				.values({
					collectionId,
					type: "mcq",
					position,
					prompt: "Pick one",
					content: { options: [{ text: "A", correct: true }] },
				})
				.returning({ id: questions.id }),
		);
	const addSession = (ownerId: string, collectionId: string, joinCode: string) =>
		insertedId(db.insert(sessions).values({ ownerId, collectionId, joinCode }).returning({ id: sessions.id }));
	const addParticipant = (sessionId: string, displayName = "Sam") =>
		insertedId(db.insert(participants).values({ sessionId, displayName }).returning({ id: participants.id }));
	const sessionCollectionId = async (sessionId: string) => {
		const [session] = await db
			.select({ collectionId: sessions.collectionId })
			.from(sessions)
			.where(eq(sessions.id, sessionId));
		return session.collectionId;
	};
	/** Takes collection_id from the session unless one is given; pins the question first, as its first open would. */
	const addResponse = async (
		sessionId: string,
		participantId: string,
		questionId: string,
		collectionId?: string,
	) => {
		const responseCollectionId = collectionId ?? (await sessionCollectionId(sessionId));
		return withDriverError(
			db.transaction((transaction) =>
				insertPinnedResponse(transaction, {
					sessionId,
					collectionId: responseCollectionId,
					participantId,
					questionId,
					answer: { selected: [0] },
				}),
			),
		);
	};
	/** A version of the question, a copy of its head. */
	const addVersion = async (questionId: string, number = 1) => {
		const [head] = await db
			.select({ collectionId: questions.collectionId, type: questions.type, prompt: questions.prompt, content: questions.content })
			.from(questions)
			.where(eq(questions.id, questionId));
		const [version] = await db
			.insert(questionVersions)
			.values({ questionId, ...head, number })
			.returning({ id: questionVersions.id });
		return version.id;
	};
	/** Pins the version to the session; the collection is the session's unless one is given. */
	const addPin = async (sessionId: string, questionId: string, versionId: string, collectionId?: string) => {
		const pinCollectionId = collectionId ?? (await sessionCollectionId(sessionId));
		await withDriverError(
			db
				.insert(sessionQuestions)
				.values({ sessionId, collectionId: pinCollectionId, questionId, questionVersionId: versionId }),
		);
	};
	const setStatus = (sessionId: string, status: "draft" | "live" | "ended") =>
		withDriverError(db.update(sessions).set({ status }).where(eq(sessions.id, sessionId)));
	const endSession = (sessionId: string) =>
		withDriverError(
			db.update(sessions).set({ status: "ended", endedAt: databaseNow() }).where(eq(sessions.id, sessionId)),
		);
	const openQuestion = (sessionId: string, questionId: string | null) =>
		withDriverError(db.update(sessions).set({ currentQuestionId: questionId }).where(eq(sessions.id, sessionId)));

	/** An instructor with a one-question collection, a session, a participant and a response. */
	async function addClassroom(tag: string) {
		const userId = await addUser(`${tag}@example.org`);
		const collectionId = await addCollection(userId);
		const questionId = await addQuestion(collectionId);
		const sessionId = await addSession(userId, collectionId, `CODE${tag.toUpperCase()}`);
		const participantId = await addParticipant(sessionId);
		const responseId = await addResponse(sessionId, participantId, questionId);
		return { userId, collectionId, questionId, sessionId, participantId, responseId };
	}

	beforeAll(async () => {
		database = await createDatabase();
		await runMigrations(database.url);
		pool = new Pool({ connectionString: database.url });
		db = drizzle(pool, { schema });
	});

	afterAll(async () => {
		await pool?.end();
		if (database) {
			await dropDatabase(database.name);
		}
	});

	beforeEach(async () => {
		// Everything else belongs to an instructor and goes with them.
		await db.delete(users);
	});

	it("creates exactly the nine tables", async () => {
		const rows = await db
			.select({ table_name: catalogTables.tableName })
			.from(catalogTables)
			.where(eq(catalogTables.tableSchema, "public"))
			.orderBy(asc(catalogTables.tableName));

		expect(rows.map((row) => row.table_name)).toEqual([
			"answer_groups",
			"audience_questions",
			"collections",
			"participants",
			"plugin_versions",
			"plugins",
			"question_versions",
			"questions",
			"responses",
			"session_presenters",
			"session_questions",
			"sessions",
			"users",
		]);
	});

	it("uses uuid keys and timestamptz columns throughout", async () => {
		const ids = await db
			.select({ table_name: catalogColumns.tableName, data_type: catalogColumns.dataType })
			.from(catalogColumns)
			.where(
				and(
					eq(catalogColumns.tableSchema, "public"),
					eq(catalogColumns.columnName, "id"),
					// An installed plugin's id is the reverse domain name its publisher chose (ADR-016).
					ne(catalogColumns.tableName, "plugins"),
				),
			);
		const times = await db
			.selectDistinct({ data_type: catalogColumns.dataType })
			.from(catalogColumns)
			.where(and(eq(catalogColumns.tableSchema, "public"), like(catalogColumns.columnName, "%\\_at")));

		// Every other table but session_questions, keyed by (session, question),
		// and plugin_versions, keyed by (plugin, version).
		expect(ids).toHaveLength(10);
		expect(new Set(ids.map((row) => row.data_type))).toEqual(new Set(["uuid"]));
		expect(times).toEqual([{ data_type: "timestamp with time zone" }]);
	});

	it("gives responses a nullable jsonb evaluation and an answer_revision integer, not null, default 0 (ADR-013)", async () => {
		const rows = await db
			.select({
				column: catalogColumns.columnName,
				type: catalogColumns.dataType,
				nullable: catalogColumns.isNullable,
				default: catalogColumns.columnDefault,
			})
			.from(catalogColumns)
			.where(
				and(
					eq(catalogColumns.tableSchema, "public"),
					eq(catalogColumns.tableName, "responses"),
					inArray(catalogColumns.columnName, ["evaluation", "answer_revision"]),
				),
			)
			.orderBy(asc(catalogColumns.columnName));

		expect(rows).toEqual([
			{ column: "answer_revision", type: "integer", nullable: "NO", default: "0" },
			{ column: "evaluation", type: "jsonb", nullable: "YES", default: null },
		]);
	});

	it("stores a response written without a check as unchecked, at revision 0, so existing answers need no reset", async () => {
		const { responseId } = await addClassroom("revision");
		const columns = responses as unknown as Record<string, unknown>;
		expect(columns.evaluation, "Drizzle's responses.evaluation").toBeDefined();
		expect(columns.answerRevision, "Drizzle's responses.answerRevision").toBeDefined();

		const [row] = await db
			.select({ evaluation: responses.evaluation, revision: responses.answerRevision })
			.from(responses)
			.where(eq(responses.id, responseId));

		expect(row).toEqual({ evaluation: null, revision: 0 });
	});

	it("applies every migration @engageed/db ships, and records each by its hash and journal time", async () => {
		const shipped = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER });

		const applied = await db
			.select({ hash: appliedMigrations.hash, createdAt: appliedMigrations.createdAt })
			.from(appliedMigrations)
			.orderBy(asc(appliedMigrations.id));

		expect(shipped.length).toBeGreaterThan(0);
		expect(applied).toEqual(shipped.map((migration) => ({ hash: migration.hash, createdAt: migration.folderMillis })));
	});

	it("is a no-op when run again", async () => {
		await expect(runMigrations(database.url)).resolves.toBeUndefined();
	});

	it("survives two migrators starting together on an empty database", async () => {
		const fresh = await createDatabase();
		try {
			await expect(
				Promise.all([runMigrations(fresh.url), runMigrations(fresh.url)]),
			).resolves.toBeDefined();
		} finally {
			await dropDatabase(fresh.name);
		}
	});

	it("rejects a second user with the same email in another case", async () => {
		await addUser("Ada@Example.org");

		await expect(addUser("ada@example.ORG")).rejects.toMatchObject({
			code: UNIQUE_VIOLATION,
			constraint: "users_email_lower_unique",
		});
	});

	it("rejects a second user with the same issuer and subject, but not the same subject at another issuer", async () => {
		await addUser("ada@example.org", "subject-1");

		await expect(addUser("ada2@example.org", "subject-1")).rejects.toMatchObject({
			code: UNIQUE_VIOLATION,
			constraint: "users_oidc_issuer_oidc_subject_unique",
		});
		await expect(addUser("ada3@example.org", "subject-1", "https://other.example.test")).resolves.toEqual(
			expect.any(String),
		);
	});

	it("rejects a second session with the same join code while the first has not ended", async () => {
		const { userId, collectionId, sessionId } = await addClassroom("a");
		await expect(addSession(userId, collectionId, "CODEA")).rejects.toMatchObject({
			code: UNIQUE_VIOLATION,
			constraint: "sessions_join_code_not_ended_unique",
		});

		await setStatus(sessionId, "live");
		await expect(addSession(userId, collectionId, "CODEA")).rejects.toMatchObject({
			code: UNIQUE_VIOLATION,
			constraint: "sessions_join_code_not_ended_unique",
		});
	});

	it("lets a join code be reused once the session that had it has ended", async () => {
		const { userId, collectionId, sessionId } = await addClassroom("a");
		await endSession(sessionId);

		const reused = await addSession(userId, collectionId, "CODEA");

		// And the ended session cannot be brought back while the code is taken.
		await expect(setStatus(sessionId, "live")).rejects.toMatchObject({ code: UNIQUE_VIOLATION });
		await endSession(reused);
		expect(await count(sessions)).toBe(2);
	});

	it("rejects a second session of a collection while the first has not ended", async () => {
		const { userId, collectionId, sessionId } = await addClassroom("a");
		await expect(addSession(userId, collectionId, "CODEB")).rejects.toMatchObject({
			code: UNIQUE_VIOLATION,
			constraint: "sessions_collection_id_not_ended_unique",
		});

		await endSession(sessionId);
		const next = await addSession(userId, collectionId, "CODEB");
		await endSession(next);
		await addSession(userId, collectionId, "CODEC");
		expect(await count(sessions)).toBe(3);
	});

	it("refuses a join code that is not upper-case", async () => {
		const { userId, collectionId } = await addClassroom("a");

		await expect(addSession(userId, collectionId, "abcd")).rejects.toMatchObject({
			code: CHECK_VIOLATION,
			constraint: "sessions_join_code_upper_case",
		});
		await expect(addSession(userId, collectionId, "AbCD")).rejects.toMatchObject({
			code: CHECK_VIOLATION,
			constraint: "sessions_join_code_upper_case",
		});
	});

	it("refuses a join code shorter than 4 or longer than 12 characters", async () => {
		const { userId, collectionId } = await addClassroom("a");

		for (const code of ["ABC", "ABCDEFGHIJKLM"]) {
			await expect(addSession(userId, collectionId, code), code).rejects.toMatchObject({
				code: CHECK_VIOLATION,
				constraint: "sessions_join_code_length",
			});
		}
		// Each in a collection of its own: a collection has one session that has not ended.
		await addSession(userId, await addCollection(userId), "ABCD");
		await addSession(userId, await addCollection(userId), "ABCDEFGHIJKL");
	});

	it("bounds the length of emails, subjects, names and titles", async () => {
		const userId = await addUser("ada@example.org");
		// Thunks, so each insert starts only when it is awaited: a rejection
		// created up front would be unhandled until its turn came.
		const cases: [() => Promise<unknown>, string][] = [
			[() => addUser(""), "users_email_length"],
			[() => addUser(`${"a".repeat(309)}@example.org`), "users_email_length"],
			[() => addUser("empty-subject@example.org", ""), "users_oidc_subject_length"],
			[() => addUser("long-subject@example.org", "s".repeat(256)), "users_oidc_subject_length"],
			[
				() => withDriverError(db.update(users).set({ displayName: "" }).where(eq(users.id, userId))),
				"users_display_name_length",
			],
			[
				() => withDriverError(db.update(users).set({ displayName: "n".repeat(81) }).where(eq(users.id, userId))),
				"users_display_name_length",
			],
			[() => addCollection(userId, ""), "collections_title_length"],
			[() => addCollection(userId, "t".repeat(201)), "collections_title_length"],
		];

		for (const [attempt, constraint] of cases) {
			await expect(attempt(), constraint).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint });
		}
		// The limits themselves are allowed, counted in characters, not bytes.
		await addUser(`${"a".repeat(308)}@example.org`);
		await addCollection(userId, "é".repeat(200));
	});

	it("bounds the length of a participant's display name", async () => {
		const { sessionId } = await addClassroom("a");

		for (const name of ["", "n".repeat(81)]) {
			await expect(addParticipant(sessionId, name)).rejects.toMatchObject({
				code: CHECK_VIOLATION,
				constraint: "participants_display_name_length",
			});
		}
		await addParticipant(sessionId, "n".repeat(80));
	});

	it("rejects a second response by one participant to one question", async () => {
		const { sessionId, participantId, questionId } = await addClassroom("a");

		await expect(addResponse(sessionId, participantId, questionId)).rejects.toMatchObject({
			code: UNIQUE_VIOLATION,
			constraint: "responses_session_id_question_id_participant_id_unique",
		});
	});

	it("lets a response be overwritten by an upsert on that constraint", async () => {
		const { sessionId, participantId, questionId } = await addClassroom("a");

		const [pin] = await db
			.select({ questionVersionId: sessionQuestions.questionVersionId })
			.from(sessionQuestions)
			.where(and(eq(sessionQuestions.sessionId, sessionId), eq(sessionQuestions.questionId, questionId)));
		const answer = { selected: [1] };
		await db
			.insert(responses)
			.values({
				sessionId,
				collectionId: await sessionCollectionId(sessionId),
				participantId,
				questionId,
				questionVersionId: pin.questionVersionId,
				answer,
			})
			.onConflictDoUpdate({
				target: [responses.sessionId, responses.questionId, responses.participantId],
				set: { answer, updatedAt: databaseNow() },
			});

		const rows = await db.select({ answer: responses.answer }).from(responses);
		expect(rows).toEqual([{ answer: { selected: [1] } }]);
	});

	it("deletes participants and responses with their session", async () => {
		const { sessionId } = await addClassroom("a");

		await db.delete(sessions).where(eq(sessions.id, sessionId));

		expect(await count(participants)).toBe(0);
		expect(await count(responses)).toBe(0);
		expect(await count(questions)).toBe(1);
	});

	it("deletes everything an instructor owns with the instructor, and nothing else", async () => {
		const { userId, sessionId, questionId } = await addClassroom("a");
		// A question open in a live session, as during a class.
		await setStatus(sessionId, "live");
		await openQuestion(sessionId, questionId);
		const b = await addClassroom("b");
		await openQuestion(b.sessionId, b.questionId);

		await db.delete(users).where(eq(users.id, userId));

		for (const table of [users, collections, questions, sessions, participants, responses]) {
			expect(await count(table), getTableName(table)).toBe(1);
		}
	});

	it("refuses to delete a collection that has session history", async () => {
		const { collectionId } = await addClassroom("a");

		await expect(
			withDriverError(db.delete(collections).where(eq(collections.id, collectionId))),
		).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION });
		expect(await count(questions)).toBe(1);
	});

	it("deletes a collection and its questions when it was never run", async () => {
		const userId = await addUser("ada@example.org");
		const collectionId = await addCollection(userId);
		await addQuestion(collectionId);

		await db.delete(collections).where(eq(collections.id, collectionId));

		expect(await count(questions)).toBe(0);
	});

	it("refuses to delete a question that has responses", async () => {
		const { questionId } = await addClassroom("a");

		await expect(
			withDriverError(db.delete(questions).where(eq(questions.id, questionId))),
		).rejects.toMatchObject({
			code: FOREIGN_KEY_VIOLATION,
			constraint: "responses_question_id_collection_id_questions_fk",
		});
	});

	it("refuses to delete the question that is open in a session until it is cleared", async () => {
		const { collectionId, sessionId } = await addClassroom("a");
		const unanswered = await addQuestion(collectionId, 1);
		await openQuestion(sessionId, unanswered);

		await expect(
			withDriverError(db.delete(questions).where(eq(questions.id, unanswered))),
		).rejects.toMatchObject({
			code: FOREIGN_KEY_VIOLATION,
			constraint: "sessions_current_question_id_collection_id_questions_fk",
		});

		await openQuestion(sessionId, null);
		await db.delete(questions).where(eq(questions.id, unanswered));
		expect(await count(questions)).toBe(1);
	});

	it("lets a session open a question of its own collection", async () => {
		const { collectionId, sessionId } = await addClassroom("a");
		const second = await addQuestion(collectionId, 1);

		await openQuestion(sessionId, second);

		const rows = await db.select({ current_question_id: sessions.currentQuestionId }).from(sessions);
		expect(rows).toEqual([{ current_question_id: second }]);
	});

	it("refuses a session's open question from another collection", async () => {
		const a = await addClassroom("a");
		const b = await addClassroom("b");
		const otherOfMine = await addQuestion(await addCollection(a.userId, "Week 2"));

		for (const questionId of [b.questionId, otherOfMine]) {
			await expect(openQuestion(a.sessionId, questionId)).rejects.toMatchObject({
				code: FOREIGN_KEY_VIOLATION,
				constraint: "sessions_current_question_id_collection_id_questions_fk",
			});
		}
	});

	it("refuses a response to a question from another collection", async () => {
		const a = await addClassroom("a");
		const b = await addClassroom("b");

		// With the session's own collection_id, the question does not match it.
		await expect(
			addResponse(a.sessionId, a.participantId, b.questionId),
		).rejects.toMatchObject({
			code: FOREIGN_KEY_VIOLATION,
			constraint: "responses_question_id_collection_id_questions_fk",
		});
		// With the question's collection_id, the session does not match it.
		await expect(
			addResponse(a.sessionId, a.participantId, b.questionId, b.collectionId),
		).rejects.toMatchObject({
			code: FOREIGN_KEY_VIOLATION,
			constraint: "responses_session_id_collection_id_sessions_fk",
		});
	});

	it("refuses a session on another instructor's collection", async () => {
		const a = await addClassroom("a");
		const b = await addClassroom("b");

		// A collection of b's without a session, so the one-session-per-collection index cannot answer first.
		const bsOther = await addCollection(b.userId, "Week 2");

		await expect(addSession(a.userId, bsOther, "CODEX")).rejects.toMatchObject({
			code: FOREIGN_KEY_VIOLATION,
			constraint: "sessions_collection_id_owner_id_collections_fk",
		});
	});

	it("refuses a response that pairs a participant with another session", async () => {
		const a = await addClassroom("a");
		const b = await addClassroom("b");

		await expect(
			addResponse(b.sessionId, a.participantId, b.questionId),
		).rejects.toMatchObject({
			code: FOREIGN_KEY_VIOLATION,
			constraint: "responses_participant_id_session_id_participants_fk",
		});
	});

	it("refuses a session status outside draft, live and ended", async () => {
		const { sessionId } = await addClassroom("a");

		// Cast past the enum's type, so the value reaches the database's own check.
		await expect(
			withDriverError(
				db
					.update(sessions)
					.set({ status: "paused" as "live" })
					.where(eq(sessions.id, sessionId)),
			),
		).rejects.toMatchObject({ code: "22P02" });
	});

	it("refuses a negative question position", async () => {
		const { collectionId } = await addClassroom("a");

		await expect(addQuestion(collectionId, -1)).rejects.toMatchObject({ code: CHECK_VIOLATION });
	});

	describe("question versions and pins (ADR-010)", () => {
		/** An instructor's collection with one question, a session of it and a participant, without answers. */
		async function addRoom(tag: string) {
			const userId = await addUser(`${tag}@example.org`);
			const collectionId = await addCollection(userId);
			const questionId = await addQuestion(collectionId);
			const sessionId = await addSession(userId, collectionId, `ROOM${tag.toUpperCase()}`);
			return { userId, collectionId, questionId, sessionId };
		}

		it("deletes a session's pins with the session, and keeps the versions", async () => {
			const { sessionId, questionId } = await addRoom("a");
			await addPin(sessionId, questionId, await addVersion(questionId));

			await db.delete(sessions).where(eq(sessions.id, sessionId));

			expect(await count(sessionQuestions)).toBe(0);
			expect(await count(questionVersions)).toBe(1);
		});

		it("deletes a question that was shown but never answered, with its versions and pins", async () => {
			const { sessionId, questionId } = await addRoom("a");
			await addPin(sessionId, questionId, await addVersion(questionId));
			await addVersion(questionId, 2);

			await db.delete(questions).where(eq(questions.id, questionId));

			expect(await count(questionVersions)).toBe(0);
			expect(await count(sessionQuestions)).toBe(0);
		});

		it("deletes a never-run collection with its questions' versions", async () => {
			const { collectionId, questionId, sessionId } = await addRoom("a");
			await addVersion(questionId);
			await db.delete(sessions).where(eq(sessions.id, sessionId));

			await db.delete(collections).where(eq(collections.id, collectionId));

			expect(await count(questionVersions)).toBe(0);
		});

		it("refuses a pin of another question's version, or of a version from another collection", async () => {
			const a = await addRoom("a");
			const b = await addRoom("b");
			const second = await addQuestion(a.collectionId, 1);
			const secondVersion = await addVersion(second);

			await expect(addPin(a.sessionId, a.questionId, secondVersion)).rejects.toMatchObject({
				code: FOREIGN_KEY_VIOLATION,
				constraint: "session_questions_question_version_fk",
			});
			await expect(addPin(a.sessionId, b.questionId, await addVersion(b.questionId))).rejects.toMatchObject({
				code: FOREIGN_KEY_VIOLATION,
				constraint: "session_questions_question_version_fk",
			});
			await expect(
				addPin(a.sessionId, b.questionId, await addVersion(b.questionId, 2), b.collectionId),
			).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION, constraint: "session_questions_session_fk" });
		});

		it("deletes an instructor's versions and pins with the instructor, and nothing else", async () => {
			const a = await addRoom("a");
			await addPin(a.sessionId, a.questionId, await addVersion(a.questionId));
			const b = await addRoom("b");
			await addPin(b.sessionId, b.questionId, await addVersion(b.questionId));

			await db.delete(users).where(eq(users.id, a.userId));

			expect(await count(questionVersions)).toBe(1);
			expect(await count(sessionQuestions)).toBe(1);
		});
	});
});

/*
 * F14, slice checker-contract (ADR-015, K4): drizzle-kit renames
 * answer_groups.latex to canonical. A rename keeps every group a running
 * install already has, where a drop and an add would lose them or refuse to
 * run. The database is first migrated only as far as the migration that made
 * answer_groups, and a group is written in that shape, with the tables below
 * as they were then (only the columns the rows need; Postgres fills the
 * rest). Then the rest of the migrations run.
 */
const asOfAnswerGroups = {
	users: pgTable("users", {
		id: uuid().primaryKey().defaultRandom(),
		oidcIssuer: text("oidc_issuer").notNull(),
		oidcSubject: text("oidc_subject").notNull(),
		email: text().notNull(),
		displayName: text("display_name").notNull(),
	}),
	collections: pgTable("collections", {
		id: uuid().primaryKey().defaultRandom(),
		ownerId: uuid("owner_id").notNull(),
		title: text().notNull(),
	}),
	questions: pgTable("questions", {
		id: uuid().primaryKey().defaultRandom(),
		collectionId: uuid("collection_id").notNull(),
		type: text().notNull(),
		position: integer().notNull(),
		prompt: text().notNull(),
		content: jsonb().notNull(),
	}),
	questionVersions: pgTable("question_versions", {
		id: uuid().primaryKey().defaultRandom(),
		questionId: uuid("question_id").notNull(),
		collectionId: uuid("collection_id").notNull(),
		number: integer().notNull(),
		type: text().notNull(),
		prompt: text().notNull(),
		content: jsonb().notNull(),
	}),
	sessions: pgTable("sessions", {
		id: uuid().primaryKey().defaultRandom(),
		ownerId: uuid("owner_id").notNull(),
		collectionId: uuid("collection_id").notNull(),
		joinCode: text("join_code").notNull(),
	}),
	sessionQuestions: pgTable("session_questions", {
		sessionId: uuid("session_id").notNull(),
		collectionId: uuid("collection_id").notNull(),
		questionId: uuid("question_id").notNull(),
		questionVersionId: uuid("question_version_id").notNull(),
	}),
	answerGroups: pgTable("answer_groups", {
		id: uuid().primaryKey().defaultRandom(),
		sessionId: uuid("session_id").notNull(),
		collectionId: uuid("collection_id").notNull(),
		questionId: uuid("question_id").notNull(),
		questionVersionId: uuid("question_version_id").notNull(),
		position: integer().notNull(),
		latex: text().notNull(),
		correct: boolean().notNull(),
	}),
};

/** The migration that made answer_groups, with its latex column. */
const ANSWER_GROUPS_MIGRATION = "0007_answer_groups";

type Journal = { entries: { tag: string }[] } & Record<string, unknown>;

/** A copy of the shipped migrations folder that stops at the given migration, as an install that had not yet upgraded past it. */
async function migrationsUpTo(lastTag: string): Promise<string> {
	const folder = await mkdtemp(path.join(tmpdir(), "engageed-migrations-"));
	await mkdir(path.join(folder, "meta"));
	const journal = JSON.parse(await readFile(path.join(MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8")) as Journal;
	const last = journal.entries.findIndex((entry) => entry.tag === lastTag);
	expect(last, `the shipped journal lists ${lastTag}`).toBeGreaterThanOrEqual(0);
	const entries = journal.entries.slice(0, last + 1);
	for (const entry of entries) {
		await copyFile(path.join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), path.join(folder, `${entry.tag}.sql`));
	}
	await writeFile(path.join(folder, "meta", "_journal.json"), JSON.stringify({ ...journal, entries }));
	return folder;
}

describe.skipIf(!reachable)("migrating answer_groups.latex to canonical (ADR-015)", () => {
	let database: { name: string; url: string };
	let partialFolder: string;
	let pool: Pool;

	beforeAll(async () => {
		database = await createDatabase();
		partialFolder = await migrationsUpTo(ANSWER_GROUPS_MIGRATION);
		await runMigrations(database.url, partialFolder);
		pool = new Pool({ connectionString: database.url });
	});

	afterAll(async () => {
		await pool?.end();
		if (partialFolder) {
			await rm(partialFolder, { recursive: true, force: true });
		}
		if (database) {
			await dropDatabase(database.name);
		}
	});

	/** Writes one live session's group of a pinned question, in the shape answer_groups had before the rename; its id. */
	async function writeGroupBeforeTheRename(latex: string): Promise<string> {
		const before = drizzle(pool);
		const tables = asOfAnswerGroups;
		const [user] = await before
			.insert(tables.users)
			.values({ oidcIssuer: "https://idp.example.test", oidcSubject: randomUUID(), email: "ada@example.org", displayName: "Ada" })
			.returning({ id: tables.users.id });
		const [collection] = await before
			.insert(tables.collections)
			.values({ ownerId: user.id, title: "Week 1" })
			.returning({ id: tables.collections.id });
		const content = { acceptedAnswers: ["2(x+1)"], maxGroups: 10 };
		const [question] = await before
			.insert(tables.questions)
			.values({ collectionId: collection.id, type: "mathsExpression", position: 0, prompt: "Expand", content })
			.returning({ id: tables.questions.id });
		const [version] = await before
			.insert(tables.questionVersions)
			.values({ questionId: question.id, collectionId: collection.id, number: 1, type: "mathsExpression", prompt: "Expand", content })
			.returning({ id: tables.questionVersions.id });
		const [session] = await before
			.insert(tables.sessions)
			.values({ ownerId: user.id, collectionId: collection.id, joinCode: "RENAME" })
			.returning({ id: tables.sessions.id });
		await before.insert(tables.sessionQuestions).values({
			sessionId: session.id,
			collectionId: collection.id,
			questionId: question.id,
			questionVersionId: version.id,
		});
		const [group] = await before
			.insert(tables.answerGroups)
			.values({
				sessionId: session.id,
				collectionId: collection.id,
				questionId: question.id,
				questionVersionId: version.id,
				position: 0,
				latex,
				correct: true,
			})
			.returning({ id: tables.answerGroups.id });
		return group.id;
	}

	it("keeps the text of a group written before the rename, now as canonical", async () => {
		const groupId = await writeGroupBeforeTheRename("2\\left(x+1\\right)");

		await runMigrations(database.url);

		const canonical = (answerGroups as unknown as Record<string, AnyPgColumn | undefined>).canonical;
		expect(canonical, "Drizzle's answerGroups.canonical").toBeDefined();
		const after = drizzle(pool, { schema });
		const rows = await after
			.select({ id: answerGroups.id, position: answerGroups.position, correct: answerGroups.correct, canonical: canonical as AnyPgColumn })
			.from(answerGroups);
		expect(rows).toEqual([{ id: groupId, position: 0, correct: true, canonical: "2\\left(x+1\\right)" }]);

		const columns = await after
			.select({ column: catalogColumns.columnName })
			.from(catalogColumns)
			.where(and(eq(catalogColumns.tableSchema, "public"), eq(catalogColumns.tableName, "answer_groups")));
		const names = columns.map((row) => row.column);
		expect(names).toContain("canonical");
		expect(names).not.toContain("latex");
	});
});
