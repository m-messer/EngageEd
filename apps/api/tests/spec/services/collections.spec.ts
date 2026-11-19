import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { collectionSchema } from "@engageed/shared";
import { collections, questions } from "../../../src/db/schema";
import { touchUpdatedAt } from "../../../src/db/timestamps";
import {
	COLLECTION_LIST_LIMIT,
	CollectionInUseError,
	CollectionNotFoundError,
	createCollectionStore,
	ownedCollection,
	type CollectionStore,
} from "../../../src/services/collections";
import { DependencyUnavailableError } from "../../../src/services/errors";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createUserStore } from "../../../src/services/users";
import {
	closedPort,
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../support/services";

// Integration test: creates and drops a throwaway database.
const ISSUER = "https://idp.example.test/realms/engageed";
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));


describe("createCollectionStore when Postgres is unreachable", () => {
	it("throws DependencyUnavailableError from every method, without the parameters", async () => {
		const postgres = createPostgres(`postgres://u:p@127.0.0.1:${await closedPort()}/db`);
		const store = createCollectionStore(postgres.db);
		const owner = randomUUID();
		const id = randomUUID();
		try {
			for (const attempt of [
				() => store.list(owner),
				() => store.create(owner, { title: "Secret title" }),
				() => store.get(owner, id),
				() => store.rename(owner, id, { title: "Secret title" }),
				() => store.delete(owner, id),
				() => store.assertCollectionFound(owner, id),
			]) {
				const error = await attempt().catch((failure: unknown) => failure);
				expect(error).toBeInstanceOf(DependencyUnavailableError);
				expect((error as DependencyUnavailableError).dependency).toBe("postgres");
				const text = JSON.stringify({ message: (error as Error).message, cause: String((error as Error).cause) });
				expect(text).not.toContain("Secret title");
			}
		} finally {
			await postgres.close();
		}
	});
});

describe("createCollectionStore without an owner", () => {
	it("refuses an empty owner id before touching the database", async () => {
		const store = createCollectionStore({} as never);

		await expect(store.list("")).rejects.toThrow(/owner id is required/);
		await expect(store.get("", randomUUID())).rejects.toThrow(/owner id is required/);
		await expect(store.assertCollectionFound("", randomUUID())).rejects.toThrow(/owner id is required/);
		expect(() => ownedCollection("", randomUUID())).toThrow(/owner id is required/);
	});
});

describe("createCollectionStore.delete on a foreign key violation", () => {
	function failingDelete(constraint: string) {
		const failure = Object.assign(new Error("violates foreign key constraint"), { code: "23503", constraint });
		// The delete of the collection itself fails, whether or not it runs in a
		// transaction after other statements (which this fake lets succeed).
		const db = {
			delete: () => ({ where: () => ({ returning: () => Promise.reject(failure) }) }),
			transaction: (run: (tx: unknown) => Promise<unknown>) => run(db),
		};
		return createCollectionStore(db as never);
	}

	it.each([
		"sessions_collection_id_owner_id_collections_fk",
		"sessions_current_question_id_collection_id_questions_fk",
		"responses_question_id_collection_id_questions_fk",
	])("is CollectionInUseError for %s, which only a session can cause", async (constraint) => {
		await expect(failingDelete(constraint).delete(randomUUID(), randomUUID())).rejects.toBeInstanceOf(
			CollectionInUseError,
		);
	});

	it("is an ordinary failure (a 500) for any other foreign key", async () => {
		const error = await failingDelete("some_future_fk")
			.delete(randomUUID(), randomUUID())
			.catch((failure: unknown) => failure);

		expect(error).not.toBeInstanceOf(CollectionInUseError);
		expect(error).not.toBeInstanceOf(DependencyUnavailableError);
		expect((error as Error).message).toBe("collections: delete failed: 23503 some_future_fk violates foreign key constraint");
	});
});

describe.runIf(servicesRequired && !reachable)("collection store (database required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but no usable Postgres answered");
	});
});

describe.skipIf(!reachable)("createCollectionStore against a live Postgres", () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let store: CollectionStore;
	let ada: string;
	let bob: string;

	const query = (sql: string, params: unknown[] = []) => postgres.db.$client.query(sql, params);

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		store = createCollectionStore(postgres.db);
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	beforeEach(async () => {
		await query("truncate users cascade");
		const users = createUserStore(postgres.db);
		ada = (await users.upsertFromIdentity({ issuer: ISSUER, subject: "ada", email: "ada@example.org", displayName: "Ada" })).id;
		bob = (await users.upsertFromIdentity({ issuer: ISSUER, subject: "bob", email: "bob@example.org", displayName: "Bob" })).id;
	});

	it("creates a collection in the shared shape, owned by the caller", async () => {
		const created = await store.create(ada, { title: "Kinematics" });

		expect(collectionSchema.parse(created)).toEqual(created);
		expect(created.createdAt).toBe(created.updatedAt);
		const { rows } = await query("select owner_id, title from collections where id = $1", [created.id]);
		expect(rows).toEqual([{ owner_id: ada, title: "Kinematics" }]);
	});

	it("lists by updatedAt, newest first, with ties broken by createdAt and then id", async () => {
		const a = await store.create(ada, { title: "a" });
		const b = await store.create(ada, { title: "b" });
		const c = await store.create(ada, { title: "c" });
		await store.create(bob, { title: "Bob's" });
		await store.rename(ada, a.id, { title: "a, renamed" });

		expect((await store.list(ada)).collections.map(({ id }) => id)).toEqual([a.id, c.id, b.id]);

		// Same updated_at and created_at for all three: the id decides.
		await query("update collections set updated_at = '2026-01-01T00:00:00Z', created_at = '2026-01-01T00:00:00Z' where owner_id = $1", [ada]);
		const byId = [a.id, b.id, c.id].sort().reverse();
		expect((await store.list(ada)).collections.map(({ id }) => id)).toEqual(byId);
		expect((await store.list(ada)).collections.map(({ id }) => id)).toEqual(byId);
	});

	it(`caps the list at ${COLLECTION_LIST_LIMIT} and says when more were left out`, async () => {
		const insert = (count: number) =>
			query(
				"insert into collections (owner_id, title, updated_at) select $1, 'n' || g, now() - g * interval '1 second' from generate_series(1, $2::int) g",
				[ada, count],
			);
		await insert(COLLECTION_LIST_LIMIT);

		const full = await store.list(ada);
		expect(full.collections).toHaveLength(COLLECTION_LIST_LIMIT);
		expect(full.hasMore).toBe(false);

		await insert(1);
		const over = await store.list(ada);
		expect(over.collections).toHaveLength(COLLECTION_LIST_LIMIT);
		expect(over.hasMore).toBe(true);
		expect(await store.list(bob)).toEqual({ collections: [], hasMore: false });
	});

	it("moves updatedAt strictly forward on every rename, even back to back", async () => {
		const created = await store.create(ada, { title: "v0" });
		let previous = created.updatedAt;
		for (const title of ["v1", "v2", "v3"]) {
			const renamed = await store.rename(ada, created.id, { title });
			expect(renamed?.title).toBe(title);
			expect(Date.parse(renamed?.updatedAt ?? "")).toBeGreaterThan(Date.parse(previous));
			expect(renamed?.createdAt).toBe(created.createdAt);
			previous = renamed?.updatedAt ?? "";
		}
	});

	it("never reads, renames or deletes another owner's collection, and leaves it unchanged", async () => {
		const bobs = await store.create(bob, { title: "Bob's" });
		const before = await query("select * from collections where id = $1", [bobs.id]);

		expect(await store.list(ada)).toEqual({ collections: [], hasMore: false });
		expect(await store.get(ada, bobs.id)).toBeUndefined();
		expect(await store.rename(ada, bobs.id, { title: "Taken" })).toBeUndefined();
		expect(await store.delete(ada, bobs.id)).toBe(false);
		await expect(store.assertCollectionFound(ada, bobs.id)).rejects.toBeInstanceOf(CollectionNotFoundError);

		const after = await query("select * from collections where id = $1", [bobs.id]);
		expect(after.rows).toEqual(before.rows);
		expect(await store.get(bob, bobs.id)).toEqual(bobs);
		await expect(store.assertCollectionFound(bob, bobs.id)).resolves.toBeUndefined();
	});

	it("treats a malformed id as not found, never an error", async () => {
		for (const id of ["nope", "", "1' or '1'='1"]) {
			expect(await store.get(ada, id)).toBeUndefined();
			expect(await store.rename(ada, id, { title: "x" })).toBeUndefined();
			expect(await store.delete(ada, id)).toBe(false);
			await expect(store.assertCollectionFound(ada, id)).rejects.toBeInstanceOf(CollectionNotFoundError);
		}
		expect(await store.list("not-a-uuid")).toEqual({ collections: [], hasMore: false });
	});

	it("deletes a collection and its questions with it", async () => {
		const created = await store.create(ada, { title: "Doomed" });
		const kept = await store.create(ada, { title: "Kept" });
		for (const [collectionId, position] of [[created.id, 0], [created.id, 1], [kept.id, 0]] as const) {
			await query(
				"insert into questions (collection_id, type, position, prompt, content) values ($1, 'mcq', $2, 'Q', '{}')",
				[collectionId, position],
			);
		}

		expect(await store.delete(ada, created.id)).toBe(true);

		expect(await store.get(ada, created.id)).toBeUndefined();
		const { rows } = await query("select collection_id from questions");
		expect(rows).toEqual([{ collection_id: kept.id }]);
		expect(await store.delete(ada, created.id)).toBe(false);
	});

	it("deletes a collection whose sessions have all ended, with those sessions, their participants and responses", async () => {
		const created = await store.create(ada, { title: "Used" });
		const kept = await store.create(ada, { title: "Kept" });
		const { rows: [question] } = await query(
			"insert into questions (collection_id, type, position, prompt, content) values ($1, 'mcq', 0, 'Q', '{}') returning id",
			[created.id],
		);
		const { rows: [session] } = await query(
			"insert into sessions (owner_id, collection_id, join_code, status) values ($1, $2, 'ABCD12', 'ended') returning id",
			[ada, created.id],
		);
		await query("insert into sessions (owner_id, collection_id, join_code, status) values ($1, $2, 'ABCD13', 'ended')", [
			ada,
			created.id,
		]);
		await query("insert into sessions (owner_id, collection_id, join_code, status) values ($1, $2, 'KEPT12', 'ended')", [
			ada,
			kept.id,
		]);
		const { rows: [participant] } = await query(
			"insert into participants (session_id, display_name) values ($1, 'Sam') returning id",
			[session.id],
		);
		await query(
			"insert into responses (session_id, collection_id, participant_id, question_id, answer) values ($1, $2, $3, $4, '{}')",
			[session.id, created.id, participant.id, question.id],
		);

		expect(await store.delete(ada, created.id)).toBe(true);

		expect(await store.get(ada, created.id)).toBeUndefined();
		expect((await query("select count(*)::int as n from questions")).rows).toEqual([{ n: 0 }]);
		expect((await query("select collection_id from sessions")).rows).toEqual([{ collection_id: kept.id }]);
		expect((await query("select count(*)::int as n from participants")).rows).toEqual([{ n: 0 }]);
		expect((await query("select count(*)::int as n from responses")).rows).toEqual([{ n: 0 }]);
	});

	it("refuses to delete a collection with a live session, and keeps it, its questions and its ended sessions", async () => {
		const created = await store.create(ada, { title: "Running" });
		await query(
			"insert into questions (collection_id, type, position, prompt, content) values ($1, 'mcq', 0, 'Q', '{}')",
			[created.id],
		);
		await query("insert into sessions (owner_id, collection_id, join_code, status) values ($1, $2, 'ENDED1', 'ended')", [
			ada,
			created.id,
		]);
		await query("insert into sessions (owner_id, collection_id, join_code, status) values ($1, $2, 'LIVE12', 'live')", [
			ada,
			created.id,
		]);

		await expect(store.delete(ada, created.id)).rejects.toBeInstanceOf(CollectionInUseError);

		expect(await store.get(ada, created.id)).toEqual(created);
		expect((await query("select count(*)::int as n from questions")).rows).toEqual([{ n: 1 }]);
		expect((await query("select join_code from sessions order by join_code")).rows).toEqual([
			{ join_code: "ENDED1" },
			{ join_code: "LIVE12" },
		]);
	});

	it("refuses to delete a collection with a draft session, and keeps both", async () => {
		const created = await store.create(ada, { title: "Drafted" });
		await query("insert into sessions (owner_id, collection_id, join_code, status) values ($1, $2, 'DRAFT1', 'draft')", [
			ada,
			created.id,
		]);

		await expect(store.delete(ada, created.id)).rejects.toBeInstanceOf(CollectionInUseError);

		expect(await store.get(ada, created.id)).toEqual(created);
		expect((await query("select join_code, status from sessions")).rows).toEqual([{ join_code: "DRAFT1", status: "draft" }]);
	});

	it("refuses to delete a collection whose session has an open question and responses", async () => {
		const created = await store.create(ada, { title: "Answered" });
		const { rows: [question] } = await query(
			"insert into questions (collection_id, type, position, prompt, content) values ($1, 'mcq', 0, 'Q', '{}') returning id",
			[created.id],
		);
		const { rows: [session] } = await query(
			"insert into sessions (owner_id, collection_id, join_code, status, current_question_id) values ($1, $2, 'RESP01', 'live', $3) returning id",
			[ada, created.id, question.id],
		);
		const { rows: [participant] } = await query(
			"insert into participants (session_id, display_name) values ($1, 'Sam') returning id",
			[session.id],
		);
		await query(
			"insert into responses (session_id, collection_id, participant_id, question_id, answer) values ($1, $2, $3, $4, '{}')",
			[session.id, created.id, participant.id, question.id],
		);

		await expect(store.delete(ada, created.id)).rejects.toBeInstanceOf(CollectionInUseError);
		expect(await store.get(ada, created.id)).toEqual(created);
	});

	describe("updatedAt never moves backwards", () => {
		const future = "2099-01-01T00:00:00.000Z";
		const justAfter = "2099-01-01T00:00:00.001Z";

		it("on a rename, when the stored value is ahead of the database clock", async () => {
			const created = await store.create(ada, { title: "v0" });
			await query("update collections set updated_at = $1 where id = $2", [future, created.id]);

			expect((await store.rename(ada, created.id, { title: "v1" }))?.updatedAt).toBe(justAfter);
		});

		it("on any Drizzle update that leaves updatedAt out ($onUpdate uses the same rule)", async () => {
			const created = await store.create(ada, { title: "v0" });
			await query("update collections set updated_at = $1 where id = $2", [future, created.id]);

			const [row] = await postgres.db
				.update(collections)
				.set({ title: "v1" })
				.where(eq(collections.id, created.id))
				.returning({ updatedAt: collections.updatedAt });
			expect(row.updatedAt.toISOString()).toBe(justAfter);
		});

		it("when touchUpdatedAt bumps a parent row on its own", async () => {
			const created = await store.create(ada, { title: "v0" });

			const [row] = await postgres.db
				.update(collections)
				.set({ updatedAt: touchUpdatedAt(collections) })
				.where(eq(collections.id, created.id))
				.returning({ updatedAt: collections.updatedAt });
			expect(row.updatedAt.getTime()).toBeGreaterThan(Date.parse(created.updatedAt));
		});
	});

	describe("ownedCollection in another table's statements", () => {
		async function questionIn(collectionId: string, prompt: string): Promise<string> {
			const { rows } = await query(
				"insert into questions (collection_id, type, position, prompt, content) values ($1, 'mcq', 0, $2, '{}') returning id",
				[collectionId, prompt],
			);
			return rows[0].id as string;
		}

		/** The F5 update as ownedCollection's doc comment shows it. */
		function renameQuestion(ownerId: string, collectionId: string, questionId: string, prompt: string) {
			return postgres.db
				.update(questions)
				.set({ prompt })
				.where(
					and(
						eq(questions.id, questionId),
						eq(questions.collectionId, collectionId),
						ownedCollection(ownerId, questions.collectionId),
					),
				)
				.returning({ id: questions.id });
		}

		/** The F5 insert as ownedCollection's doc comment shows it. */
		async function addQuestion(ownerId: string, collectionId: string, prompt: string) {
			const result = await postgres.db.execute(
				sql`insert into questions (collection_id, type, position, prompt, content)
					select ${collectionId}::uuid, 'mcq', 0, ${prompt}, '{}'::jsonb
					where ${ownedCollection(ownerId, collectionId)} returning id`,
			);
			return result.rows;
		}

		const prompts = async () => (await query("select prompt from questions order by prompt")).rows.map((r) => r.prompt);

		it("lets the owner update and insert", async () => {
			const mine = await store.create(ada, { title: "Mine" });
			const question = await questionIn(mine.id, "Q1");

			expect(await renameQuestion(ada, mine.id, question, "Q1 edited")).toEqual([{ id: question }]);
			expect(await addQuestion(ada, mine.id, "Q2")).toHaveLength(1);
			expect(await prompts()).toEqual(["Q1 edited", "Q2"]);
		});

		it("refuses another owner's collection for update and insert", async () => {
			const bobs = await store.create(bob, { title: "Bob's" });
			const question = await questionIn(bobs.id, "Bob Q");

			expect(await renameQuestion(ada, bobs.id, question, "Taken")).toEqual([]);
			expect(await addQuestion(ada, bobs.id, "Planted")).toEqual([]);
			expect(await prompts()).toEqual(["Bob Q"]);
		});

		it("refuses Bob's question paired with Ada's own collection id", async () => {
			const mine = await store.create(ada, { title: "Mine" });
			const bobs = await store.create(bob, { title: "Bob's" });
			const bobsQuestion = await questionIn(bobs.id, "Bob Q");

			expect(await renameQuestion(ada, mine.id, bobsQuestion, "Taken")).toEqual([]);
			expect(await prompts()).toEqual(["Bob Q"]);
		});

		it("refuses Ada's own question under her other collection's id", async () => {
			const first = await store.create(ada, { title: "First" });
			const second = await store.create(ada, { title: "Second" });
			const question = await questionIn(first.id, "Q");

			expect(await renameQuestion(ada, second.id, question, "Moved")).toEqual([]);
			expect(await prompts()).toEqual(["Q"]);
		});
	});
});
