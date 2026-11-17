import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import {
	COLLECTION_TITLE_MAX_LENGTH,
	collectionListResponseSchema,
	collectionResponseSchema,
	errorResponseSchema,
} from "@engageed/shared";
import { ApiError } from "../../../src/middleware/errors";
import {
	COLLECTION_IN_USE,
	COLLECTION_NOT_FOUND,
	collectionIdParam,
	toCollectionApiError,
} from "../../../src/routes/collections";
import {
	COLLECTION_LIST_LIMIT,
	CollectionInUseError,
	CollectionNotFoundError,
	type CollectionStore,
} from "../../../src/services/collections";
import { DependencyUnavailableError } from "../../../src/services/errors";
import { createCollectionsTestApp, signIn, unusedCollections, type SignedInInstructor } from "../../support/collections";

/** A clock that only moves when the test says so. */
function manualClock(start = Date.parse("2026-11-17T09:00:00.000Z")) {
	let current = start;
	return { now: () => current, advance: (ms: number) => (current += ms) };
}

async function setup(options: Parameters<typeof createCollectionsTestApp>[0] = {}) {
	const test = createCollectionsTestApp(options);
	const ada = await signIn(test.app, test.oidc, "Ada");
	const bob = await signIn(test.app, test.oidc, "Bob");
	return { ...test, ada, bob };
}

async function create(app: Express, who: SignedInInstructor, title: string) {
	const res = await request(app).post("/api/collections").set("Cookie", who.cookie).send({ title }).expect(201);
	return collectionResponseSchema.parse(res.body).collection;
}

const NOT_FOUND_BODY = { error: COLLECTION_NOT_FOUND };

describe("POST /api/collections", () => {
	it("creates a collection with a trimmed title and answers 201 with the shared shape", async () => {
		const { app, ada, collections } = await setup();

		const res = await request(app)
			.post("/api/collections")
			.set("Cookie", ada.cookie)
			.send({ title: "  Week 1: Kinematics  " })
			.expect(201);

		const { collection } = collectionResponseSchema.parse(res.body);
		expect(collection.title).toBe("Week 1: Kinematics");
		expect(collection.createdAt).toBe(collection.updatedAt);
		expect(Object.keys(res.body.collection).sort()).toEqual(["createdAt", "id", "title", "updatedAt"]);
		expect(res.headers["cache-control"]).toBe("no-store");
		expect(collections.all()).toEqual([{ ...collection, ownerId: ada.id }]);
	});

	it("ignores unknown fields, so a client can never pick the owner, id or timestamps", async () => {
		const { app, ada, bob, collections } = await setup();
		const forgedId = randomUUID();

		const res = await request(app)
			.post("/api/collections")
			.set("Cookie", ada.cookie)
			.send({ title: "Mine", id: forgedId, ownerId: bob.id, createdAt: "2000-01-01T00:00:00.000Z" })
			.expect(201);

		const { collection } = collectionResponseSchema.parse(res.body);
		expect(collection.id).not.toBe(forgedId);
		expect(collection.createdAt).not.toBe("2000-01-01T00:00:00.000Z");
		expect(collections.all()).toEqual([expect.objectContaining({ id: collection.id, ownerId: ada.id })]);
	});

	it("allows duplicate titles", async () => {
		const { app, ada } = await setup();

		const first = await create(app, ada, "Same");
		const second = await create(app, ada, "Same");

		expect(second.id).not.toBe(first.id);
	});

	it.each([
		[{}, "You must enter a title."],
		[{ title: 42 }, "You must enter a title."],
		[{ title: "   " }, "You must enter a title."],
		[{ title: "x".repeat(COLLECTION_TITLE_MAX_LENGTH + 1) }, "The title must be at most 200 characters long."],
		[{ title: "Line\nbreak" }, "The title cannot contain line breaks or control characters."],
		[{ title: "\u200B" }, "The title must contain at least one visible character."],
		[{ title: " \u200B\u200D\uFEFF " }, "The title must contain at least one visible character."],
		[{ title: "Week \u202E1" }, "The title cannot contain text-direction control characters."],
		[{ title: "\u2066Week\u2069" }, "The title cannot contain text-direction control characters."],
	])("answers 400 with the first validation message for %j", async (body, message) => {
		const { app, ada, collections } = await setup();

		const res = await request(app).post("/api/collections").set("Cookie", ada.cookie).send(body).expect(400);

		expect(errorResponseSchema.parse(res.body)).toEqual({ error: message });
		expect(collections.all()).toEqual([]);
	});

	it("accepts a title of exactly the maximum length", async () => {
		const { app, ada } = await setup();

		const collection = await create(app, ada, "x".repeat(COLLECTION_TITLE_MAX_LENGTH));

		expect(collection.title).toHaveLength(COLLECTION_TITLE_MAX_LENGTH);
	});

	it("answers 400 for a body that is not a JSON object", async () => {
		const { app, ada } = await setup();

		const res = await request(app)
			.post("/api/collections")
			.set("Cookie", ada.cookie)
			.set("Content-Type", "application/json")
			.send("[]")
			.expect(400);
		expect(res.body).toEqual({ error: "The request body must be a JSON object." });
	});
});

describe("GET /api/collections", () => {
	it("lists only the caller's collections, most recently updated first", async () => {
		const clock = manualClock();
		const { app, ada, bob } = await setup({ now: clock.now });
		const first = await create(app, ada, "First");
		clock.advance(1000);
		const second = await create(app, ada, "Second");
		clock.advance(1000);
		await create(app, bob, "Bob's");
		clock.advance(1000);
		await request(app)
			.patch(`/api/collections/${first.id}`)
			.set("Cookie", ada.cookie)
			.send({ title: "First, renamed" })
			.expect(200);

		const res = await request(app).get("/api/collections").set("Cookie", ada.cookie).expect(200);

		const { collections } = collectionListResponseSchema.parse(res.body);
		expect(collections.map((collection) => collection.id)).toEqual([first.id, second.id]);
		expect(collections[0].title).toBe("First, renamed");
		expect(res.headers["cache-control"]).toBe("no-store");
	});

	it("breaks ties on updatedAt the same way every time", async () => {
		const clock = manualClock();
		const { app, ada } = await setup({ now: clock.now });
		for (const title of ["a", "b", "c", "d"]) {
			await create(app, ada, title);
		}

		const first = await request(app).get("/api/collections").set("Cookie", ada.cookie).expect(200);
		const again = await request(app).get("/api/collections").set("Cookie", ada.cookie).expect(200);

		expect(first.body.collections).toHaveLength(4);
		expect(again.body).toEqual(first.body);
	});

	it("is an empty list for an instructor with no collections", async () => {
		const { app, ada } = await setup();

		const res = await request(app).get("/api/collections").set("Cookie", ada.cookie).expect(200);

		expect(collectionListResponseSchema.parse(res.body)).toEqual({ collections: [], hasMore: false });
	});

	it(`returns at most ${COLLECTION_LIST_LIMIT} with hasMore, newest first`, async () => {
		const clock = manualClock();
		const { app, ada, collections } = await setup({ now: clock.now });
		const created = [];
		for (let i = 0; i < COLLECTION_LIST_LIMIT; i++) {
			clock.advance(1);
			created.push(await collections.create(ada.id, { title: `c${i}` }));
		}

		const full = collectionListResponseSchema.parse(
			(await request(app).get("/api/collections").set("Cookie", ada.cookie).expect(200)).body,
		);
		expect(full.collections).toHaveLength(COLLECTION_LIST_LIMIT);
		expect(full.hasMore).toBe(false);

		clock.advance(1);
		const newest = await collections.create(ada.id, { title: "newest" });
		const over = collectionListResponseSchema.parse(
			(await request(app).get("/api/collections").set("Cookie", ada.cookie).expect(200)).body,
		);
		expect(over.hasMore).toBe(true);
		expect(over.collections).toHaveLength(COLLECTION_LIST_LIMIT);
		expect(over.collections[0].id).toBe(newest.id);
		expect(over.collections.map(({ id }) => id)).not.toContain(created[0].id);
	});
});

describe("GET /api/collections/:id", () => {
	it("returns the caller's collection", async () => {
		const { app, ada } = await setup();
		const created = await create(app, ada, "Optics");

		const res = await request(app).get(`/api/collections/${created.id}`).set("Cookie", ada.cookie).expect(200);

		expect(collectionResponseSchema.parse(res.body)).toEqual({ collection: created });
	});

	it("matches the id in either letter case, as Postgres does", async () => {
		const { app, ada } = await setup();
		const created = await create(app, ada, "Optics");

		await request(app).get(`/api/collections/${created.id.toUpperCase()}`).set("Cookie", ada.cookie).expect(200);
	});

	it.each(["not-a-uuid", "1", "00000000-0000-0000-0000-00000000000g", "%27%20or%201%3D1--"])(
		"answers the not-found 404 for the non-UUID id %s",
		async (id) => {
			const { app, ada } = await setup({ collections: unusedCollections });

			const res = await request(app).get(`/api/collections/${id}`).set("Cookie", ada.cookie).expect(404);

			expect(res.body).toEqual(NOT_FOUND_BODY);
		},
	);
});

describe("PATCH /api/collections/:id", () => {
	it("renames the collection, trimmed, with a later updatedAt", async () => {
		const clock = manualClock();
		const { app, ada } = await setup({ now: clock.now });
		const created = await create(app, ada, "Old");

		// The same instant: updatedAt must still move forward.
		const res = await request(app)
			.patch(`/api/collections/${created.id}`)
			.set("Cookie", ada.cookie)
			.send({ title: "  New  ", createdAt: "2000-01-01T00:00:00.000Z", ownerId: randomUUID() })
			.expect(200);

		const { collection } = collectionResponseSchema.parse(res.body);
		expect(collection).toEqual({ ...created, title: "New", updatedAt: expect.any(String) });
		expect(Date.parse(collection.updatedAt)).toBeGreaterThan(Date.parse(created.updatedAt));
		expect(res.headers["cache-control"]).toBe("no-store");
	});

	it("answers 400 with the first validation message and changes nothing", async () => {
		const { app, ada, collections } = await setup();
		const created = await create(app, ada, "Keep");

		const res = await request(app)
			.patch(`/api/collections/${created.id}`)
			.set("Cookie", ada.cookie)
			.send({ title: "" })
			.expect(400);

		expect(res.body).toEqual({ error: "You must enter a title." });
		expect(collections.all()).toEqual([{ ...created, ownerId: ada.id }]);
	});

	it("answers 404 for an unknown or non-UUID id", async () => {
		const { app, ada } = await setup();

		for (const id of [randomUUID(), "nope"]) {
			const res = await request(app)
				.patch(`/api/collections/${id}`)
				.set("Cookie", ada.cookie)
				.send({ title: "x" })
				.expect(404);
			expect(res.body).toEqual(NOT_FOUND_BODY);
		}
	});
});

describe("DELETE /api/collections/:id", () => {
	it("deletes the collection and answers 204 with no body", async () => {
		const { app, ada, collections } = await setup();
		const created = await create(app, ada, "Doomed");

		const res = await request(app)
			.delete(`/api/collections/${created.id}`)
			.set("Cookie", ada.cookie)
			.set("Content-Type", "application/json")
			.expect(204);

		expect(res.text).toBe("");
		expect(collections.all()).toEqual([]);
		await request(app).get(`/api/collections/${created.id}`).set("Cookie", ada.cookie).expect(404);
	});

	it("answers 409 and keeps the collection when a session references it", async () => {
		const { app, ada, collections } = await setup();
		const created = await create(app, ada, "Used");
		collections.addSession(created.id);

		const res = await request(app)
			.delete(`/api/collections/${created.id}`)
			.set("Cookie", ada.cookie)
			.set("Content-Type", "application/json")
			.expect(409);

		expect(res.body).toEqual({ error: COLLECTION_IN_USE });
		expect(collections.all()).toEqual([{ ...created, ownerId: ada.id }]);
	});

	it("answers 404 for an unknown or non-UUID id", async () => {
		const { app, ada } = await setup();

		for (const id of [randomUUID(), "nope"]) {
			const res = await request(app)
				.delete(`/api/collections/${id}`)
				.set("Cookie", ada.cookie)
				.set("Content-Type", "application/json")
				.expect(404);
			expect(res.body).toEqual(NOT_FOUND_BODY);
		}
	});
});

describe("collections across instructors", () => {
	/** Everything about a response a caller could compare, except the per-request headers. */
	function observable(res: request.Response) {
		const { date: _date, "set-cookie": _cookie, ...headers } = res.headers;
		return { status: res.status, headers, text: res.text };
	}

	it("never shows Bob's collections in Ada's list", async () => {
		const { app, ada, bob } = await setup();
		await create(app, bob, "Bob's secret");

		const res = await request(app).get("/api/collections").set("Cookie", ada.cookie).expect(200);

		expect(res.body).toEqual({ collections: [], hasMore: false });
		expect(res.text).not.toContain("Bob's secret");
	});

	it("gives Ada exactly the unknown-id response when she reads, renames or deletes Bob's collection", async () => {
		const { app, ada, bob, collections } = await setup();
		const bobs = await create(app, bob, "Bob's");
		const before = collections.all();
		const unknown = randomUUID();

		const attempts = [
			(id: string) => request(app).get(`/api/collections/${id}`).set("Cookie", ada.cookie),
			(id: string) =>
				request(app).patch(`/api/collections/${id}`).set("Cookie", ada.cookie).send({ title: "Taken over" }),
			(id: string) =>
				request(app).delete(`/api/collections/${id}`).set("Cookie", ada.cookie).set("Content-Type", "application/json"),
		];
		for (const attempt of attempts) {
			const theirs = await attempt(bobs.id);
			const nobodys = await attempt(unknown);

			expect(theirs.status).toBe(404);
			expect(theirs.body).toEqual(NOT_FOUND_BODY);
			expect(observable(theirs)).toEqual(observable(nobodys));
		}

		expect(collections.all()).toEqual(before);
		const still = await request(app).get(`/api/collections/${bobs.id}`).set("Cookie", bob.cookie).expect(200);
		expect(collectionResponseSchema.parse(still.body)).toEqual({ collection: bobs });
	});

	it("does not let Ada delete Bob's collection even when it has sessions (404, not 409)", async () => {
		const { app, ada, bob, collections } = await setup();
		const bobs = await create(app, bob, "Bob's");
		collections.addSession(bobs.id);

		const res = await request(app)
			.delete(`/api/collections/${bobs.id}`)
			.set("Cookie", ada.cookie)
			.set("Content-Type", "application/json")
			.expect(404);

		expect(res.body).toEqual(NOT_FOUND_BODY);
	});
});

describe("collections without a session or the right Content-Type", () => {
	it("answers 401 on every route when no one is signed in", async () => {
		const { app } = createCollectionsTestApp({ collections: unusedCollections });
		const id = randomUUID();

		for (const req of [
			request(app).get("/api/collections"),
			request(app).post("/api/collections").send({ title: "x" }),
			request(app).get(`/api/collections/${id}`),
			request(app).patch(`/api/collections/${id}`).send({ title: "x" }),
			request(app).delete(`/api/collections/${id}`).set("Content-Type", "application/json"),
		]) {
			const res = await req;
			expect(res.status).toBe(401);
			expect(res.body).toEqual({ error: "Not signed in." });
		}
	});

	it("answers 401 for a cookie that names no session", async () => {
		const { app } = createCollectionsTestApp({ collections: unusedCollections });

		await request(app).get("/api/collections").set("Cookie", "engageed_session=forged").expect(401);
	});

	it("answers 415 to POST, PATCH and DELETE that are not application/json, and changes nothing", async () => {
		const { app, ada, collections } = await setup();
		const created = await create(app, ada, "Keep");

		for (const req of [
			request(app).post("/api/collections").set("Cookie", ada.cookie).type("form").send({ title: "x" }),
			request(app).patch(`/api/collections/${created.id}`).set("Cookie", ada.cookie).type("form").send({ title: "x" }),
			request(app).patch(`/api/collections/${created.id}`).set("Cookie", ada.cookie).set("Content-Type", "text/plain").send('{"title":"x"}'),
			request(app).delete(`/api/collections/${created.id}`).set("Cookie", ada.cookie),
		]) {
			const res = await req;
			expect(res.status).toBe(415);
			expect(res.body).toEqual({ error: "Requests must be sent as application/json." });
		}
		expect(collections.all()).toEqual([{ ...created, ownerId: ada.id }]);
	});
});

describe("collections when Postgres is down", () => {
	it("answers 503 with the generic message on every route", async () => {
		const down = () => Promise.reject(new DependencyUnavailableError("postgres", new Error("ECONNREFUSED")));
		const failing: CollectionStore = {
			list: down,
			create: down,
			get: down,
			rename: down,
			delete: down,
			assertCollectionFound: down,
		};
		const { app, ada } = await setup({ collections: failing });
		const id = randomUUID();

		for (const req of [
			request(app).get("/api/collections").set("Cookie", ada.cookie),
			request(app).post("/api/collections").set("Cookie", ada.cookie).send({ title: "x" }),
			request(app).get(`/api/collections/${id}`).set("Cookie", ada.cookie),
			request(app).patch(`/api/collections/${id}`).set("Cookie", ada.cookie).send({ title: "x" }),
			request(app).delete(`/api/collections/${id}`).set("Cookie", ada.cookie).set("Content-Type", "application/json"),
		]) {
			const res = await req;
			expect(res.status).toBe(503);
			expect(res.body).toEqual({ error: "Service temporarily unavailable. Try again shortly." });
		}
	});
});

describe("helpers for routes nested in a collection", () => {
	it("maps the store's errors to the collection 404 and 409, and passes others through", () => {
		expect(toCollectionApiError(new CollectionNotFoundError())).toEqual(new ApiError(404, COLLECTION_NOT_FOUND));
		expect(toCollectionApiError(new CollectionInUseError())).toEqual(new ApiError(409, COLLECTION_IN_USE));
		const other = new Error("boom");
		expect(toCollectionApiError(other)).toBe(other);
	});

	it("accepts a UUID parameter and turns anything else into the 404", () => {
		const id = randomUUID();
		expect(collectionIdParam(id)).toBe(id);
		expect(() => collectionIdParam("abc")).toThrow(new ApiError(404, COLLECTION_NOT_FOUND));
	});
});
