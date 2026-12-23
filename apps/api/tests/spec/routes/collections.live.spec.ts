import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { count, eq } from "drizzle-orm";
import { collectionListResponseSchema, collectionResponseSchema } from "@engageed/shared";
import { collections, questions, sessions } from "@engageed/db";
import { COLLECTION_IN_USE, COLLECTION_NOT_FOUND } from "../../../src/routes/collections";
import { createCollectionStore } from "../../../src/services/collections";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createUserStore } from "../../../src/services/users";
import { createCollectionsTestApp, signIn, type SignedInInstructor } from "../../support/collections";
import type { FakeOidc } from "../../support/auth";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../support/services";

// Integration test: the collection routes over the real user and collection
// stores in a throwaway Postgres database. Sessions stay in memory.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("collection routes (database required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but no usable Postgres answered");
	});
});

describe.skipIf(!reachable)("collection routes against a live Postgres", () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let app: Express;
	let oidc: FakeOidc;
	let ada: SignedInInstructor;
	let bob: SignedInInstructor;


	async function create(who: SignedInInstructor, title: string) {
		const res = await request(app).post("/api/collections").set("Cookie", who.cookie).send({ title }).expect(201);
		return collectionResponseSchema.parse(res.body).collection;
	}

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		({ app, oidc } = createCollectionsTestApp({
			users: createUserStore(postgres.db),
			collections: createCollectionStore(postgres.db),
		}));
		ada = await signIn(app, oidc, "Ada");
		bob = await signIn(app, oidc, "Bob");
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	it("creates, lists newest-updated first, renames and deletes", async () => {
		const first = await create(ada, "  First  ");
		const second = await create(ada, "Second");
		expect(first.title).toBe("First");

		const renamed = await request(app)
			.patch(`/api/collections/${first.id}`)
			.set("Cookie", ada.cookie)
			.send({ title: "First, renamed" })
			.expect(200);
		const { collection } = collectionResponseSchema.parse(renamed.body);
		expect(Date.parse(collection.updatedAt)).toBeGreaterThan(Date.parse(first.updatedAt));

		const list = await request(app).get("/api/collections").set("Cookie", ada.cookie).expect(200);
		const ids = collectionListResponseSchema.parse(list.body).collections.map(({ id }) => id);
		expect(ids.slice(0, 2)).toEqual([first.id, second.id]);

		await request(app)
			.delete(`/api/collections/${second.id}`)
			.set("Cookie", ada.cookie)
			.set("Content-Type", "application/json")
			.expect(204);
		await request(app).get(`/api/collections/${second.id}`).set("Cookie", ada.cookie).expect(404);
	});

	it("gives Ada the unknown-id response for Bob's collection and leaves his row untouched", async () => {
		const bobs = await create(bob, "Bob's");
		const before = await postgres.db.select().from(collections).where(eq(collections.id, bobs.id));
		const unknown = randomUUID();

		const list = await request(app).get("/api/collections").set("Cookie", ada.cookie).expect(200);
		expect(list.text).not.toContain(bobs.id);

		for (const attempt of [
			(id: string) => request(app).get(`/api/collections/${id}`).set("Cookie", ada.cookie),
			(id: string) => request(app).patch(`/api/collections/${id}`).set("Cookie", ada.cookie).send({ title: "Mine" }),
			(id: string) =>
				request(app).delete(`/api/collections/${id}`).set("Cookie", ada.cookie).set("Content-Type", "application/json"),
		]) {
			const theirs = await attempt(bobs.id);
			const nobodys = await attempt(unknown);
			expect(theirs.status).toBe(404);
			expect(theirs.text).toBe(JSON.stringify({ error: COLLECTION_NOT_FOUND }));
			expect(theirs.text).toBe(nobodys.text);
			expect(theirs.headers["content-length"]).toBe(nobodys.headers["content-length"]);
		}

		const after = await postgres.db.select().from(collections).where(eq(collections.id, bobs.id));
		expect(after).toEqual(before);
	});

	it("answers 404 for a non-UUID id rather than a database error", async () => {
		const res = await request(app).get("/api/collections/not-a-uuid").set("Cookie", ada.cookie).expect(404);
		expect(res.body).toEqual({ error: COLLECTION_NOT_FOUND });
	});

	it("deletes the questions with the collection", async () => {
		const doomed = await create(ada, "Doomed");
		await postgres.db
			.insert(questions)
			.values({ collectionId: doomed.id, type: "io.github.m-messer.engageed.mcq", position: 0, prompt: "Q", content: {} });

		await request(app)
			.delete(`/api/collections/${doomed.id}`)
			.set("Cookie", ada.cookie)
			.set("Content-Type", "application/json")
			.expect(204);

		expect(
			await postgres.db.select({ n: count() }).from(questions).where(eq(questions.collectionId, doomed.id)),
		).toEqual([{ n: 0 }]);
	});

	it("answers 409 when a session references the collection, and keeps it", async () => {
		const used = await create(ada, "Used");
		await postgres.db.insert(sessions).values({ ownerId: ada.id, collectionId: used.id, joinCode: "WXYZ34" });

		const res = await request(app)
			.delete(`/api/collections/${used.id}`)
			.set("Cookie", ada.cookie)
			.set("Content-Type", "application/json")
			.expect(409);

		expect(res.body).toEqual({ error: COLLECTION_IN_USE });
		const still = await request(app).get(`/api/collections/${used.id}`).set("Cookie", ada.cookie).expect(200);
		expect(collectionResponseSchema.parse(still.body)).toEqual({ collection: used });
	});
});
