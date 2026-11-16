import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { loadConfig } from "../../../src/config";
import { runMigrations } from "../../../src/db/migrate";

// Integration test: needs a Postgres it may create databases on. It uses
// TEST_DATABASE_URL, else DATABASE_URL, else the compose stack's default, and
// never touches the database in that URL: every run works in throwaway
// databases that it creates and drops. With no server reachable the suite is
// skipped, unless REQUIRE_TEST_DATABASE=1 (`npm run test:integration`).
const serverUrl = process.env.TEST_DATABASE_URL ?? loadConfig().databaseUrl;
const required = process.env.REQUIRE_TEST_DATABASE === "1";

async function isReachable(url: string): Promise<boolean> {
	const client = new Client({ connectionString: url, connectionTimeoutMillis: 1500 });
	// A failed connection can also emit; without a listener that would throw.
	client.on("error", () => undefined);
	try {
		await client.connect();
		await client.query("select 1");
		return true;
	} catch {
		return false;
	} finally {
		await client.end().catch(() => undefined);
	}
}

const reachable = await isReachable(serverUrl);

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

describe.runIf(required && !reachable)("migrations (database required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_DATABASE=1 but no Postgres answered at the configured URL");
	});
});

describe.skipIf(!reachable)("migrations", () => {
	let database: { name: string; url: string };
	let pool: Pool;

	async function one(sql: string, params: unknown[] = []): Promise<string> {
		const result = await pool.query(sql, params);
		return result.rows[0].id;
	}

	async function count(table: string): Promise<number> {
		const result = await pool.query(`select count(*)::int as n from ${table}`);
		return result.rows[0].n;
	}

	const addUser = (email: string) =>
		one(
			"insert into users (email, password_hash, display_name) values ($1, 'hash', 'Name') returning id",
			[email],
		);
	const addCollection = (ownerId: string) =>
		one("insert into collections (owner_id, title) values ($1, 'Week 1') returning id", [ownerId]);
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
	const addParticipant = (sessionId: string) =>
		one("insert into participants (session_id, display_name) values ($1, 'Sam') returning id", [
			sessionId,
		]);
	const addResponse = (sessionId: string, participantId: string, questionId: string) =>
		one(
			`insert into responses (session_id, participant_id, question_id, answer)
			 values ($1, $2, $3, '{"selected":[0]}') returning id`,
			[sessionId, participantId, questionId],
		);

	/** An instructor with a one-question collection, a session, a participant and a response. */
	async function addClassroom(tag: string) {
		const userId = await addUser(`${tag}@example.org`);
		const collectionId = await addCollection(userId);
		const questionId = await addQuestion(collectionId);
		const sessionId = await addSession(userId, collectionId, `CODE-${tag}`);
		const participantId = await addParticipant(sessionId);
		const responseId = await addResponse(sessionId, participantId, questionId);
		return { userId, collectionId, questionId, sessionId, participantId, responseId };
	}

	beforeAll(async () => {
		database = await createDatabase();
		await runMigrations(database.url);
		pool = new Pool({ connectionString: database.url });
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

	it("creates exactly the six tables", async () => {
		const result = await pool.query(
			"select table_name from information_schema.tables where table_schema = 'public' order by 1",
		);

		expect(result.rows.map((row) => row.table_name)).toEqual([
			"collections",
			"participants",
			"questions",
			"responses",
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

		expect(ids.rows).toHaveLength(6);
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

	it("rejects a second session with the same join code", async () => {
		const { userId, collectionId } = await addClassroom("a");

		await expect(addSession(userId, collectionId, "CODE-a")).rejects.toMatchObject({
			code: UNIQUE_VIOLATION,
			constraint: "sessions_join_code_unique",
		});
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

		await pool.query(
			`insert into responses (session_id, participant_id, question_id, answer)
			 values ($1, $2, $3, '{"selected":[1]}')
			 on conflict (session_id, question_id, participant_id)
			 do update set answer = excluded.answer, updated_at = now()`,
			[sessionId, participantId, questionId],
		);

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
		const { userId } = await addClassroom("a");
		await addClassroom("b");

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
			constraint: "responses_question_id_questions_id_fk",
		});
	});

	it("clears the open question of a session when that question is deleted", async () => {
		const { collectionId, sessionId } = await addClassroom("a");
		const unanswered = await addQuestion(collectionId, 1);
		await pool.query("update sessions set current_question_id = $1 where id = $2", [
			unanswered,
			sessionId,
		]);

		await pool.query("delete from questions where id = $1", [unanswered]);

		const result = await pool.query("select current_question_id from sessions");
		expect(result.rows).toEqual([{ current_question_id: null }]);
	});

	it("refuses a session on another instructor's collection", async () => {
		const a = await addClassroom("a");
		const b = await addClassroom("b");

		await expect(addSession(a.userId, b.collectionId, "CODE-x")).rejects.toMatchObject({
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
});
