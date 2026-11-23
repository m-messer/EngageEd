import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { and, eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import {
	collections,
	databaseNow,
	questions,
	questionVersions,
	responses,
	schema,
	sessionQuestions,
	sessions,
	users,
} from "@engageed/db";
import { runMigrations } from "../../../src/db/migrate";
import { driverError } from "../../../src/services/pg-errors";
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
	await onServer((client) => client.query(`create database ${name}`));
	const url = new URL(serverUrl);
	url.pathname = `/${name}`;
	return { name, url: url.toString() };
}

async function dropDatabase(name: string): Promise<void> {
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

	async function one(sql: string, params: unknown[] = []): Promise<string> {
		const result = await pool.query(sql, params);
		return result.rows[0].id;
	}

	async function count(table: string): Promise<number> {
		const result = await pool.query(`select count(*)::int as n from ${table}`);
		return result.rows[0].n;
	}

	const addUser = (email: string, subject: string = randomUUID()) =>
		one(
			"insert into users (oidc_issuer, oidc_subject, email, display_name) values ('https://idp.example.test', $2, $1, 'Name') returning id",
			[email, subject],
		);
	const addCollection = (ownerId: string, title = "Week 1") =>
		one("insert into collections (owner_id, title) values ($1, $2) returning id", [ownerId, title]);
	const addQuestion = (collectionId: string, position = 0) =>
		one(
			`insert into questions (collection_id, type, position, prompt, content)
			 values ($1, 'mcq', $2, 'Pick one', $3) returning id`,
			[collectionId, position, JSON.stringify({ options: [{ text: "A", correct: true }] })],
		);
	const addSession = (ownerId: string, collectionId: string, joinCode: string) =>
		one(
			"insert into sessions (owner_id, collection_id, join_code) values ($1, $2, $3) returning id",
			[ownerId, collectionId, joinCode],
		);
	const addParticipant = (sessionId: string, displayName = "Sam") =>
		one("insert into participants (session_id, display_name) values ($1, $2) returning id", [
			sessionId,
			displayName,
		]);
	/** Awaits a Drizzle query and, if it fails, rethrows the driver's error that Drizzle wrapped, with its code and constraint. */
	async function withDriverError<Result>(pending: PromiseLike<Result>): Promise<Result> {
		try {
			return await pending;
		} catch (error) {
			throw driverError(error);
		}
	}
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
	const endSession = (sessionId: string) =>
		pool.query("update sessions set status = 'ended', ended_at = now() where id = $1", [sessionId]);
	const openQuestion = (sessionId: string, questionId: string | null) =>
		pool.query("update sessions set current_question_id = $1 where id = $2", [
			questionId,
			sessionId,
		]);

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
		await pool.query("truncate users cascade");
	});

	it("creates exactly the eight tables", async () => {
		const result = await pool.query(
			"select table_name from information_schema.tables where table_schema = 'public' order by 1",
		);

		expect(result.rows.map((row) => row.table_name)).toEqual([
			"collections",
			"participants",
			"question_versions",
			"questions",
			"responses",
			"session_questions",
			"sessions",
			"users",
		]);
	});

	it("uses uuid keys and timestamptz columns throughout", async () => {
		const ids = await pool.query(
			`select table_name, data_type from information_schema.columns
			 where table_schema = 'public' and column_name = 'id'`,
		);
		const times = await pool.query(
			`select distinct data_type from information_schema.columns
			 where table_schema = 'public' and column_name like '%\\_at'`,
		);

		// Every table but session_questions, which is keyed by (session, question).
		expect(ids.rows).toHaveLength(7);
		expect(new Set(ids.rows.map((row) => row.data_type))).toEqual(new Set(["uuid"]));
		expect(times.rows).toEqual([{ data_type: "timestamp with time zone" }]);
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
		await expect(
			one(
				"insert into users (oidc_issuer, oidc_subject, email, display_name) values ('https://other.example.test', 'subject-1', 'ada3@example.org', 'Ada') returning id",
			),
		).resolves.toEqual(expect.any(String));
	});

	it("rejects a second session with the same join code while the first has not ended", async () => {
		const { userId, collectionId, sessionId } = await addClassroom("a");
		await expect(addSession(userId, collectionId, "CODEA")).rejects.toMatchObject({
			code: UNIQUE_VIOLATION,
			constraint: "sessions_join_code_not_ended_unique",
		});

		await pool.query("update sessions set status = 'live' where id = $1", [sessionId]);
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
		await expect(
			pool.query("update sessions set status = 'live' where id = $1", [sessionId]),
		).rejects.toMatchObject({ code: UNIQUE_VIOLATION });
		await endSession(reused);
		expect(await count("sessions")).toBe(2);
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
		expect(await count("sessions")).toBe(3);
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
				() => pool.query("update users set display_name = '' where id = $1", [userId]),
				"users_display_name_length",
			],
			[
				() => pool.query("update users set display_name = $2 where id = $1", [userId, "n".repeat(81)]),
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

		const result = await pool.query("select answer from responses");
		expect(result.rows).toEqual([{ answer: { selected: [1] } }]);
	});

	it("deletes participants and responses with their session", async () => {
		const { sessionId } = await addClassroom("a");

		await pool.query("delete from sessions where id = $1", [sessionId]);

		expect(await count("participants")).toBe(0);
		expect(await count("responses")).toBe(0);
		expect(await count("questions")).toBe(1);
	});

	it("deletes everything an instructor owns with the instructor, and nothing else", async () => {
		const { userId, sessionId, questionId } = await addClassroom("a");
		// A question open in a live session, as during a class.
		await pool.query("update sessions set status = 'live' where id = $1", [sessionId]);
		await openQuestion(sessionId, questionId);
		const b = await addClassroom("b");
		await openQuestion(b.sessionId, b.questionId);

		await pool.query("delete from users where id = $1", [userId]);

		for (const table of [
			"users",
			"collections",
			"questions",
			"sessions",
			"participants",
			"responses",
		]) {
			expect(await count(table), table).toBe(1);
		}
	});

	it("refuses to delete a collection that has session history", async () => {
		const { collectionId } = await addClassroom("a");

		await expect(
			pool.query("delete from collections where id = $1", [collectionId]),
		).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION });
		expect(await count("questions")).toBe(1);
	});

	it("deletes a collection and its questions when it was never run", async () => {
		const userId = await addUser("ada@example.org");
		const collectionId = await addCollection(userId);
		await addQuestion(collectionId);

		await pool.query("delete from collections where id = $1", [collectionId]);

		expect(await count("questions")).toBe(0);
	});

	it("refuses to delete a question that has responses", async () => {
		const { questionId } = await addClassroom("a");

		await expect(
			pool.query("delete from questions where id = $1", [questionId]),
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
			pool.query("delete from questions where id = $1", [unanswered]),
		).rejects.toMatchObject({
			code: FOREIGN_KEY_VIOLATION,
			constraint: "sessions_current_question_id_collection_id_questions_fk",
		});

		await openQuestion(sessionId, null);
		await pool.query("delete from questions where id = $1", [unanswered]);
		expect(await count("questions")).toBe(1);
	});

	it("lets a session open a question of its own collection", async () => {
		const { collectionId, sessionId } = await addClassroom("a");
		const second = await addQuestion(collectionId, 1);

		await openQuestion(sessionId, second);

		const result = await pool.query("select current_question_id from sessions");
		expect(result.rows).toEqual([{ current_question_id: second }]);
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

		await expect(
			pool.query("update sessions set status = 'paused' where id = $1", [sessionId]),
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

			expect(await count("session_questions")).toBe(0);
			expect(await count("question_versions")).toBe(1);
		});

		it("deletes a question that was shown but never answered, with its versions and pins", async () => {
			const { sessionId, questionId } = await addRoom("a");
			await addPin(sessionId, questionId, await addVersion(questionId));
			await addVersion(questionId, 2);

			await db.delete(questions).where(eq(questions.id, questionId));

			expect(await count("question_versions")).toBe(0);
			expect(await count("session_questions")).toBe(0);
		});

		it("deletes a never-run collection with its questions' versions", async () => {
			const { collectionId, questionId, sessionId } = await addRoom("a");
			await addVersion(questionId);
			await db.delete(sessions).where(eq(sessions.id, sessionId));

			await db.delete(collections).where(eq(collections.id, collectionId));

			expect(await count("question_versions")).toBe(0);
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

			expect(await count("question_versions")).toBe(1);
			expect(await count("session_questions")).toBe(1);
		});
	});
});
