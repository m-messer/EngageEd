import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { collectionSchema } from "@engageed/shared";
import {
	COLLECTION_LIST_LIMIT,
	CollectionInUseError,
	createCollectionStore,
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
				() => store.ownsCollection(owner, id),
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
		await expect(store.ownsCollection("", randomUUID())).rejects.toThrow(/owner id is required/);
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

		expect((await store.list(ada)).map(({ id }) => id)).toEqual([a.id, c.id, b.id]);

		// Same updated_at and created_at for all three: the id decides.
		await query("update collections set updated_at = '2026-01-01T00:00:00Z', created_at = '2026-01-01T00:00:00Z' where owner_id = $1", [ada]);
		const byId = [a.id, b.id, c.id].sort().reverse();
		expect((await store.list(ada)).map(({ id }) => id)).toEqual(byId);
		expect((await store.list(ada)).map(({ id }) => id)).toEqual(byId);
	});

	it(`caps the list at ${COLLECTION_LIST_LIMIT}`, async () => {
		await query(
			"insert into collections (owner_id, title) select $1, 'n' || g from generate_series(1, $2::int) g",
			[ada, COLLECTION_LIST_LIMIT + 5],
		);

		expect(await store.list(ada)).toHaveLength(COLLECTION_LIST_LIMIT);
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

		expect(await store.list(ada)).toEqual([]);
		expect(await store.get(ada, bobs.id)).toBeUndefined();
		expect(await store.rename(ada, bobs.id, { title: "Taken" })).toBeUndefined();
		expect(await store.delete(ada, bobs.id)).toBe(false);
		expect(await store.ownsCollection(ada, bobs.id)).toBe(false);

		const after = await query("select * from collections where id = $1", [bobs.id]);
		expect(after.rows).toEqual(before.rows);
		expect(await store.get(bob, bobs.id)).toEqual(bobs);
		expect(await store.ownsCollection(bob, bobs.id)).toBe(true);
	});

	it("treats a malformed id as not found, never an error", async () => {
		for (const id of ["nope", "", "1' or '1'='1"]) {
			expect(await store.get(ada, id)).toBeUndefined();
			expect(await store.rename(ada, id, { title: "x" })).toBeUndefined();
			expect(await store.delete(ada, id)).toBe(false);
			expect(await store.ownsCollection(ada, id)).toBe(false);
		}
		expect(await store.list("not-a-uuid")).toEqual([]);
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

	it("refuses to delete a collection a session references, and keeps it and its questions", async () => {
		const created = await store.create(ada, { title: "Used" });
		await query(
			"insert into questions (collection_id, type, position, prompt, content) values ($1, 'mcq', 0, 'Q', '{}')",
			[created.id],
		);
		await query("insert into sessions (owner_id, collection_id, join_code, status) values ($1, $2, 'ABCD12', 'ended')", [
			ada,
			created.id,
		]);

		await expect(store.delete(ada, created.id)).rejects.toBeInstanceOf(CollectionInUseError);

		expect(await store.get(ada, created.id)).toEqual(created);
		expect((await query("select count(*)::int as n from questions")).rows).toEqual([{ n: 1 }]);
	});
});
