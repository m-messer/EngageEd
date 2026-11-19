import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request, { type Response } from "supertest";
import type { Express } from "express";
import { z } from "zod";
import { collectionSchema, errorResponseSchema } from "@engageed/shared";
import { createMemorySessionStore, type FakeOidc } from "../../support/auth";
import { createCollectionsTestApp, signIn, type SignedInInstructor } from "../../support/collections";

// Acceptance tests for F4 "Collections + educator home" (API), written from
// the acceptance criteria. Each describe block names the criterion it checks.
// The app is the real one (createApp, the auth service and the collections
// router) over the in-memory stores in tests/support; the live variant
// (collections.live.spec.ts) runs the same flows against Postgres and Valkey.

/** The shared response schemas, strict at every level, so an extra field (ownerId) fails. */
const strictCollection = collectionSchema.strict();
const strictCollectionResponse = z.object({ collection: strictCollection }).strict();
const strictListResponse = z.object({ collections: z.array(strictCollection), hasMore: z.boolean() }).strict();

const BASE = "/api/collections";
const url = (id: string) => `${BASE}/${id}`;

type Body = unknown;

function withCookie(req: request.Test, cookie?: string) {
	return cookie ? req.set("Cookie", cookie) : req;
}

const list = (app: Express, cookie?: string) => withCookie(request(app).get(BASE), cookie);
const read = (app: Express, id: string, cookie?: string) => withCookie(request(app).get(url(id)), cookie);
const create = (app: Express, body: Body, cookie?: string) =>
	withCookie(request(app).post(BASE), cookie).send(body as object);
const rename = (app: Express, id: string, body: Body, cookie?: string) =>
	withCookie(request(app).patch(url(id)), cookie).send(body as object);
const remove = (app: Express, id: string, cookie?: string) =>
	withCookie(request(app).delete(url(id)), cookie).set("Content-Type", "application/json").send({});

function expectJsonError(res: Response, status: number) {
	expect(res.status, `body ${res.text}`).toBe(status);
	expect(res.type).toBe("application/json");
	expect(res.text).not.toMatch(/<html|<!doctype|<pre>/i);
	expect(errorResponseSchema.strict().safeParse(res.body).success, `body ${res.text}`).toBe(true);
}

function expectNoOwnerLeak(res: Response, ...others: SignedInInstructor[]) {
	expect(res.text).not.toMatch(/owner/i);
	for (const other of others) {
		expect(res.text).not.toContain(other.id);
	}
}

/** A clock the test moves forward, so "most recently updated" never ties. */
function clock(start = Date.parse("2026-11-17T09:00:00Z")) {
	let now = start;
	return { now: () => now, tick: (ms = 1000) => void (now += ms) };
}

async function twoInstructors(options: Parameters<typeof createCollectionsTestApp>[0] = {}) {
	const test = createCollectionsTestApp(options);
	const ada = await signIn(test.app, test.oidc, "Ada");
	const bob = await signIn(test.app, test.oidc, "Bob");
	return { ...test, ada, bob };
}

async function created(app: Express, cookie: string, title: string) {
	const res = await create(app, { title }, cookie).expect(201);
	return strictCollectionResponse.parse(res.body).collection;
}

describe("AC1: create, list, read, rename and delete one's own collection", () => {
	it("walks the whole lifecycle with the right statuses and shapes", async () => {
		const time = clock();
		const { app, ada } = await twoInstructors({ now: time.now });

		const first = await create(app, { title: "  Week 1 quiz \t" }, ada.cookie);
		expect(first.status).toBe(201);
		const one = strictCollectionResponse.parse(first.body).collection;
		expect(one.title).toBe("Week 1 quiz");
		expect(one.createdAt).toBe(one.updatedAt);
		time.tick();
		const two = await created(app, ada.cookie, "Week 2 quiz");

		const listed = strictListResponse.parse((await list(app, ada.cookie).expect(200)).body).collections;
		expect(listed.map((c) => c.id)).toEqual([two.id, one.id]);
		expect(listed[1]).toEqual(one);

		const got = await read(app, one.id, ada.cookie).expect(200);
		expect(strictCollectionResponse.parse(got.body)).toEqual({ collection: one });

		time.tick();
		const patched = await rename(app, one.id, { title: " Week 1 (revised) " }, ada.cookie);
		expect(patched.status).toBe(200);
		const renamed = strictCollectionResponse.parse(patched.body).collection;
		expect(renamed).toMatchObject({ id: one.id, title: "Week 1 (revised)", createdAt: one.createdAt });
		expect(Date.parse(renamed.updatedAt)).toBeGreaterThan(Date.parse(one.updatedAt));

		const afterRename = strictListResponse.parse((await list(app, ada.cookie).expect(200)).body).collections;
		expect(afterRename.map((c) => c.id)).toEqual([one.id, two.id]);
		expect(afterRename[0]).toEqual(renamed);
		expect(strictCollectionResponse.parse((await read(app, one.id, ada.cookie).expect(200)).body).collection).toEqual(
			renamed,
		);

		const deleted = await remove(app, one.id, ada.cookie);
		expect(deleted.status).toBe(204);
		expect(deleted.text).toBe("");
		expectJsonError(await read(app, one.id, ada.cookie), 404);
		expectJsonError(await rename(app, one.id, { title: "Back" }, ada.cookie), 404);
		expectJsonError(await remove(app, one.id, ada.cookie), 404);
		const final = strictListResponse.parse((await list(app, ada.cookie).expect(200)).body).collections;
		expect(final.map((c) => c.id)).toEqual([two.id]);
	});

	it("moves updatedAt strictly forward on a rename even within the same millisecond", async () => {
		const frozen = () => Date.parse("2026-11-17T09:00:00Z");
		const { app, ada } = await twoInstructors({ now: frozen });
		const one = await created(app, ada.cookie, "Same instant");

		const first = strictCollectionResponse.parse((await rename(app, one.id, { title: "A" }, ada.cookie).expect(200)).body);
		const second = strictCollectionResponse.parse((await rename(app, one.id, { title: "B" }, ada.cookie).expect(200)).body);

		expect(Date.parse(first.collection.updatedAt)).toBeGreaterThan(Date.parse(one.updatedAt));
		expect(Date.parse(second.collection.updatedAt)).toBeGreaterThan(Date.parse(first.collection.updatedAt));
	});

	it("renaming to the same title still counts as an update and moves it to the top", async () => {
		const time = clock();
		const { app, ada } = await twoInstructors({ now: time.now });
		const one = await created(app, ada.cookie, "Unchanged");
		time.tick();
		const two = await created(app, ada.cookie, "Newer");
		time.tick();

		const same = strictCollectionResponse.parse((await rename(app, one.id, { title: "Unchanged" }, ada.cookie).expect(200)).body);

		expect(Date.parse(same.collection.updatedAt)).toBeGreaterThan(Date.parse(one.updatedAt));
		const ids = strictListResponse.parse((await list(app, ada.cookie).expect(200)).body).collections.map((c) => c.id);
		expect(ids).toEqual([one.id, two.id]);
	});
});

describe("AC2: the list holds only the caller's collections, most recently updated first", () => {
	it("orders by updatedAt descending across creates and renames and excludes others' collections", async () => {
		const time = clock();
		const { app, ada, bob } = await twoInstructors({ now: time.now });
		const ids: string[] = [];
		for (const title of ["a", "b", "c"]) {
			ids.push((await created(app, ada.cookie, title)).id);
			time.tick();
			await created(app, bob.cookie, `bob ${title}`);
			time.tick();
		}
		await rename(app, ids[1], { title: "b2" }, ada.cookie).expect(200);

		const res = await list(app, ada.cookie).expect(200);
		const listed = strictListResponse.parse(res.body).collections;
		expect(listed.map((c) => c.title)).toEqual(["b2", "c", "a"]);
		const stamps = listed.map((c) => Date.parse(c.updatedAt));
		expect([...stamps].sort((x, y) => y - x)).toEqual(stamps);
		expectNoOwnerLeak(res, bob);
	});

	it("is an empty array for a new instructor", async () => {
		const { app, ada, bob } = await twoInstructors();
		await created(app, bob.cookie, "Bob's");
		expect(strictListResponse.parse((await list(app, ada.cookie).expect(200)).body)).toEqual({ collections: [], hasMore: false });
	});
});

describe("AC3: an instructor cannot read, rename or delete another's collection, or see it listed", () => {
	const directions = [
		["Ada on Bob's", "ada", "bob"],
		["Bob on Ada's", "bob", "ada"],
	] as const;

	it.each(directions)("%s: GET, PATCH and DELETE answer exactly the unknown-id 404, and nothing changes", async (_label, actorKey, ownerKey) => {
		const time = clock();
		const t = await twoInstructors({ now: time.now });
		const actor = t[actorKey];
		const owner = t[ownerKey];
		const theirs = await created(t.app, owner.cookie, "Owner's collection");
		await created(t.app, actor.cookie, "Actor's own");
		time.tick();
		const unknown = randomUUID();

		const pairs: Array<[string, Response, Response]> = [
			["GET", await read(t.app, theirs.id, actor.cookie), await read(t.app, unknown, actor.cookie)],
			[
				"PATCH",
				await rename(t.app, theirs.id, { title: "Hijacked" }, actor.cookie),
				await rename(t.app, unknown, { title: "Hijacked" }, actor.cookie),
			],
			[
				"PATCH (upper-case id)",
				await rename(t.app, theirs.id.toUpperCase(), { title: "Hijacked" }, actor.cookie),
				await rename(t.app, unknown.toUpperCase(), { title: "Hijacked" }, actor.cookie),
			],
			["DELETE", await remove(t.app, theirs.id, actor.cookie), await remove(t.app, unknown, actor.cookie)],
			[
				"PATCH with an invalid body",
				await rename(t.app, theirs.id, { title: "" }, actor.cookie),
				await rename(t.app, unknown, { title: "" }, actor.cookie),
			],
		];
		for (const [method, other, missing] of pairs) {
			if (!method.includes("invalid")) {
				expectJsonError(other, 404);
			}
			expect({ method, status: other.status, body: other.body, type: other.type }).toEqual({
				method,
				status: missing.status,
				body: missing.body,
				type: missing.type,
			});
			expect(other.text, method).toBe(missing.text);
			expect(other.text).not.toContain("Owner's collection");
		}

		const actorList = await list(t.app, actor.cookie).expect(200);
		expect(strictListResponse.parse(actorList.body).collections.map((c) => c.id)).not.toContain(theirs.id);
		expectNoOwnerLeak(actorList, owner);

		const still = strictCollectionResponse.parse((await read(t.app, theirs.id, owner.cookie).expect(200)).body);
		expect(still.collection).toEqual(theirs);
		const ownerList = strictListResponse.parse((await list(t.app, owner.cookie).expect(200)).body).collections;
		expect(ownerList).toContainEqual(theirs);
		expect(t.collections.all().find((c) => c.id === theirs.id)).toMatchObject({ ownerId: owner.id, title: theirs.title });

		await remove(t.app, theirs.id, owner.cookie).expect(204);
		expectJsonError(await read(t.app, theirs.id, owner.cookie), 404);
	});

	it("a collection with a live session gives another instructor 404 on DELETE, never 409", async () => {
		const t = await twoInstructors();
		const bobs = await created(t.app, t.bob.cookie, "Has a session");
		t.collections.addSession(bobs.id);

		const res = await remove(t.app, bobs.id, t.ada.cookie);
		const missing = await remove(t.app, randomUUID(), t.ada.cookie);
		expectJsonError(res, 404);
		expect(res.body).toEqual(missing.body);
		expect(t.collections.all().map((c) => c.id)).toContain(bobs.id);
	});
});

describe("AC4: every route answers 401 { error } without a valid session, and has no effect", () => {
	function routes(id: string) {
		return [
			["GET list", (app: Express, cookie?: string) => list(app, cookie)],
			["POST", (app: Express, cookie?: string) => create(app, { title: "Sneaky" }, cookie)],
			["GET one", (app: Express, cookie?: string) => read(app, id, cookie)],
			["PATCH", (app: Express, cookie?: string) => rename(app, id, { title: "Sneaky" }, cookie)],
			["DELETE", (app: Express, cookie?: string) => remove(app, id, cookie)],
		] as const;
	}

	async function expectAll401(app: Express, id: string, cookie: string | undefined, snapshot: () => unknown) {
		const before = JSON.stringify(snapshot());
		for (const [name, call] of routes(id)) {
			const res = await call(app, cookie);
			expectJsonError(res, 401);
			expect(res.text, name).not.toContain("Ada's");
		}
		expect(JSON.stringify(snapshot())).toBe(before);
	}

	it("with no cookie at all", async () => {
		const { app, ada, collections } = await twoInstructors();
		const mine = await created(app, ada.cookie, "Ada's");
		await expectAll401(app, mine.id, undefined, () => collections.all());
	});

	it.each([
		["a made-up session id", () => `engageed_session=${randomBytes(32).toString("base64url")}`],
		["a malformed value", () => "engageed_session=abc"],
		["an empty value", () => "engageed_session="],
		["a differently named cookie", () => `session=${randomBytes(32).toString("base64url")}`],
	])("with %s", async (_label, cookie) => {
		const { app, ada, collections } = await twoInstructors();
		const mine = await created(app, ada.cookie, "Ada's");
		await expectAll401(app, mine.id, cookie(), () => collections.all());
	});

	it("with a cookie whose session has expired", async () => {
		let now = Date.now();
		const sessions = createMemorySessionStore(() => now, { ttlSeconds: 60, maxAgeSeconds: 3600 });
		const { app, ada, collections } = await twoInstructors({ sessions });
		const mine = await created(app, ada.cookie, "Ada's");
		now += 61_000;
		await expectAll401(app, mine.id, ada.cookie, () => collections.all());
	});

	it("after logout, with the cookie that was valid before", async () => {
		const { app, ada, collections } = await twoInstructors();
		const mine = await created(app, ada.cookie, "Ada's");
		await request(app).post("/api/auth/logout").set("Cookie", ada.cookie).send({}).expect(204);
		await expectAll401(app, mine.id, ada.cookie, () => collections.all());
	});
});

describe("AC5: invalid titles are 400 { error } and change nothing; 200 characters is accepted", () => {
	const invalid: Array<[string, unknown]> = [
		["a missing title", {}],
		["an empty title", { title: "" }],
		["a space-only title", { title: "     " }],
		["a 201-character title", { title: "x".repeat(201) }],
		["201 characters after trimming", { title: ` ${"x".repeat(201)} ` }],
		["a number", { title: 42 }],
		["null", { title: null }],
		["a boolean", { title: true }],
		["an array", { title: ["Week 1"] }],
		["an object", { title: { text: "Week 1" } }],
		["a line feed", { title: "Week\n1" }],
		["a carriage return", { title: "Week\r1" }],
		["a tab inside", { title: "Week\t1" }],
		["a NUL", { title: "Week\u00001" }],
		["DEL", { title: "Week\u007f1" }],
		["a C1 control", { title: "Week\u00851" }],
		["a line separator", { title: "Week 1" }],
		["a paragraph separator", { title: "Week 1" }],
	];

	it.each(invalid)("POST with %s", async (_label, body) => {
		const { app, ada, collections } = await twoInstructors();
		expectJsonError(await create(app, body, ada.cookie), 400);
		expect(collections.all()).toEqual([]);
	});

	it.each(invalid)("PATCH with %s", async (_label, body) => {
		const { app, ada, collections } = await twoInstructors();
		const mine = await created(app, ada.cookie, "Original");
		expectJsonError(await rename(app, mine.id, body, ada.cookie), 400);
		expect(collections.all()).toEqual([{ ...mine, ownerId: ada.id }]);
	});

	it.each([
		["an array", "[]"],
		["an array holding a valid body", '[{"title":"Week 1"}]'],
		["a string", '"Week 1"'],
		["a number", "42"],
		["null", "null"],
		["malformed JSON", '{"title":'],
		["an empty body", ""],
	])("POST and PATCH with a body that is %s", async (_label, raw) => {
		const { app, ada, collections } = await twoInstructors();
		const mine = await created(app, ada.cookie, "Original");
		const post = await request(app).post(BASE).set("Cookie", ada.cookie).set("Content-Type", "application/json").send(raw);
		const patch = await request(app)
			.patch(url(mine.id))
			.set("Cookie", ada.cookie)
			.set("Content-Type", "application/json")
			.send(raw);
		expectJsonError(post, 400);
		expectJsonError(patch, 400);
		expect(collections.all()).toEqual([{ ...mine, ownerId: ada.id }]);
	});

	it("accepts a title of exactly 200 characters on create and rename, also with surrounding spaces", async () => {
		const { app, ada } = await twoInstructors();
		const title = "t".repeat(200);
		const made = await created(app, ada.cookie, title);
		expect(made.title).toBe(title);

		const other = "r".repeat(200);
		const res = await rename(app, made.id, { title: `  ${other}  ` }, ada.cookie).expect(200);
		expect(strictCollectionResponse.parse(res.body).collection.title).toBe(other);
		const padded = await created(app, ada.cookie, `   ${title}   `);
		expect(padded.title).toBe(title);
	});

	it("accepts ordinary Unicode and punctuation", async () => {
		const { app, ada } = await twoInstructors();
		const title = "Ünïcødé — «quiz» 第3週 ✓ <b>&amp;</b>";
		expect((await created(app, ada.cookie, title)).title).toBe(title);
	});
});

describe("AC6: the body cannot set or change the owner, id or timestamps", () => {
	const chosenId = "11111111-1111-4111-8111-111111111111";
	const longAgo = "2000-01-01T00:00:00.000Z";

	it("on create, extra fields are ignored or refused and the caller owns the new collection", async () => {
		const time = clock();
		const { app, ada, bob, collections } = await twoInstructors({ now: time.now });
		const res = await create(
			app,
			{
				title: "Mine",
				id: chosenId,
				ownerId: bob.id,
				owner_id: bob.id,
				owner: bob.id,
				createdAt: longAgo,
				updatedAt: longAgo,
				created_at: longAgo,
				updated_at: longAgo,
			},
			ada.cookie,
		);

		expect([201, 400]).toContain(res.status);
		if (res.status === 400) {
			expectJsonError(res, 400);
			expect(collections.all()).toEqual([]);
			return;
		}
		const made = strictCollectionResponse.parse(res.body).collection;
		expect(made.id).not.toBe(chosenId);
		expect(made.createdAt).toBe(new Date(time.now()).toISOString());
		expect(made.updatedAt).toBe(made.createdAt);
		expect(collections.all()).toEqual([{ ...made, ownerId: ada.id }]);
		expect(strictListResponse.parse((await list(app, bob.cookie).expect(200)).body).collections).toEqual([]);
		expectJsonError(await read(app, chosenId, ada.cookie), 404);
	});

	it("on rename, extra fields cannot move the collection to another owner or rewrite id and timestamps", async () => {
		const time = clock();
		const { app, ada, bob, collections } = await twoInstructors({ now: time.now });
		const mine = await created(app, ada.cookie, "Mine");
		time.tick();

		const res = await rename(
			app,
			mine.id,
			{
				title: "Renamed",
				id: chosenId,
				ownerId: bob.id,
				owner_id: bob.id,
				createdAt: longAgo,
				updatedAt: longAgo,
			},
			ada.cookie,
		);

		expect([200, 400]).toContain(res.status);
		const row = collections.all().find((c) => c.ownerId === ada.id);
		expect(row?.id).toBe(mine.id);
		expect(row?.createdAt).toBe(mine.createdAt);
		expect(Date.parse(row?.updatedAt ?? "")).toBeGreaterThanOrEqual(Date.parse(mine.updatedAt));
		expect(collections.all()).toHaveLength(1);
		if (res.status === 200) {
			const body = strictCollectionResponse.parse(res.body).collection;
			expect(body).toMatchObject({ id: mine.id, title: "Renamed", createdAt: mine.createdAt });
			expect(body.updatedAt).not.toBe(longAgo);
		}
		await read(app, mine.id, ada.cookie).expect(200);
		expectJsonError(await read(app, mine.id, bob.cookie), 404);
		expect(strictListResponse.parse((await list(app, bob.cookie).expect(200)).body).collections).toEqual([]);
		expectJsonError(await read(app, chosenId, ada.cookie), 404);
	});
});

describe("AC7: an id that is not a UUID is a 404 JSON response, never a 500", () => {
	async function cases(app: Express, oidc: FakeOidc) {
		// One real id, so "UUID with trailing junk" refers to an existing collection.
		const { ada } = { ada: await signIn(app, oidc, "Ada") };
		const real = await created(app, ada.cookie, "Real");
		const ids = [
			"abc",
			"1",
			"0",
			"-1",
			"..%2Fx",
			"..%2F..%2Fauth%2Fme",
			"%2e%2e",
			"null",
			"undefined",
			"a".repeat(2000),
			`${real.id}x`,
			`${real.id}%20`,
			`${real.id}%00`,
			`${real.id}'`,
			`${real.id}.json`,
			`${real.id.replace(/-/g, "")}`,
			`{${real.id}}`,
			"zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz",
			"%E2%80%A8",
			"' OR '1'='1",
		];
		return { ada, real, ids };
	}

	it("for GET, PATCH and DELETE", async () => {
		const { app, collections, oidc } = createCollectionsTestApp();
		const { ada, real, ids } = await cases(app, oidc);
		for (const id of ids) {
			for (const [method, res] of [
				["GET", await read(app, encodeURI(id).replace(/'/g, "%27"), ada.cookie)],
				["PATCH", await rename(app, encodeURI(id).replace(/'/g, "%27"), { title: "Changed" }, ada.cookie)],
				["DELETE", await remove(app, encodeURI(id).replace(/'/g, "%27"), ada.cookie)],
			] as const) {
				expect({ id: id.slice(0, 60), method, status: res.status }).toEqual({ id: id.slice(0, 60), method, status: 404 });
				expectJsonError(res, 404);
			}
		}
		expect(collections.all()).toEqual([{ ...real, ownerId: ada.id }]);
	});

	it("for a literal ../x path", async () => {
		const { app, oidc } = createCollectionsTestApp();
		const ada = await signIn(app, oidc, "Ada");
		const res = await request(app).get(`${BASE}/../x`).set("Cookie", ada.cookie);
		expectJsonError(res, 404);
	});
});

describe("AC8: state-changing requests that are not application/json are rejected and have no effect", () => {
	const types: Array<[string, string, string]> = [
		["text/plain carrying JSON", "text/plain", '{"title":"Smuggled"}'],
		["a form", "application/x-www-form-urlencoded", "title=Smuggled"],
		["multipart", "multipart/form-data; boundary=x", '--x\r\nContent-Disposition: form-data; name="title"\r\n\r\nSmuggled\r\n--x--\r\n'],
		["application/xml", "application/xml", "<title>Smuggled</title>"],
		["application/jsonp", "application/jsonp", '{"title":"Smuggled"}'],
		["text/json", "text/json", '{"title":"Smuggled"}'],
	];

	it.each(types)("POST, PATCH and DELETE with %s", async (_label, type, raw) => {
		const { app, ada, collections } = await twoInstructors();
		const mine = await created(app, ada.cookie, "Original");
		const before = collections.all();

		for (const res of [
			await request(app).post(BASE).set("Cookie", ada.cookie).set("Content-Type", type).send(raw),
			await request(app).patch(url(mine.id)).set("Cookie", ada.cookie).set("Content-Type", type).send(raw),
			await request(app).delete(url(mine.id)).set("Cookie", ada.cookie).set("Content-Type", type).send(raw),
		]) {
			expect(res.status).toBeGreaterThanOrEqual(400);
			expect(res.status).toBeLessThan(500);
			expectJsonError(res, res.status);
		}
		expect(collections.all()).toEqual(before);
	});

	it("POST, PATCH and DELETE with no Content-Type at all", async () => {
		const { app, ada, collections } = await twoInstructors();
		const mine = await created(app, ada.cookie, "Original");
		const before = collections.all();

		for (const res of [
			await request(app).post(BASE).set("Cookie", ada.cookie),
			await request(app).patch(url(mine.id)).set("Cookie", ada.cookie),
			await request(app).delete(url(mine.id)).set("Cookie", ada.cookie),
		]) {
			expect(res.status).toBeGreaterThanOrEqual(400);
			expect(res.status).toBeLessThan(500);
			expectJsonError(res, res.status);
		}
		expect(collections.all()).toEqual(before);
	});

	it("accepts application/json with a charset parameter", async () => {
		const { app, ada } = await twoInstructors();
		await request(app)
			.post(BASE)
			.set("Cookie", ada.cookie)
			.set("Content-Type", "application/json; charset=utf-8")
			.send(JSON.stringify({ title: "Charset" }))
			.expect(201);
	});
});

describe("AC9: a collection that has a live session cannot be deleted", () => {
	it("answers 409 { error }, and the collection stays readable, listed and renamable", async () => {
		const { app, ada, collections } = await twoInstructors();
		const mine = await created(app, ada.cookie, "In use");
		collections.addSession(mine.id);

		expectJsonError(await remove(app, mine.id, ada.cookie), 409);
		expectJsonError(await remove(app, mine.id, ada.cookie), 409);

		expect(strictCollectionResponse.parse((await read(app, mine.id, ada.cookie).expect(200)).body).collection).toEqual(mine);
		expect(strictListResponse.parse((await list(app, ada.cookie).expect(200)).body).collections).toEqual([mine]);
		await rename(app, mine.id, { title: "Still mine" }, ada.cookie).expect(200);
	});
	// Question removal on delete needs the questions table: see collections.live.spec.ts.
});

describe("AC10: every body matches the shared schema and nothing exposes owners", () => {
	it("checks each route's success and error bodies", async () => {
		const time = clock();
		const { app, ada, bob, collections } = await twoInstructors({ now: time.now });
		const bobs = await created(app, bob.cookie, "Bob's");
		const responses: Response[] = [];

		const post = await create(app, { title: "Ada's" }, ada.cookie).expect(201);
		responses.push(post);
		const id = strictCollectionResponse.parse(post.body).collection.id;
		responses.push(await list(app, ada.cookie).expect(200));
		strictListResponse.parse(responses.at(-1)?.body);
		responses.push(await read(app, id, ada.cookie).expect(200));
		strictCollectionResponse.parse(responses.at(-1)?.body);
		responses.push(await rename(app, id, { title: "Ada's 2" }, ada.cookie).expect(200));
		strictCollectionResponse.parse(responses.at(-1)?.body);

		const errors = [
			await create(app, { title: "" }, ada.cookie),
			await read(app, bobs.id, ada.cookie),
			await read(app, "abc", ada.cookie),
			await list(app),
			await request(app).post(BASE).set("Cookie", ada.cookie).set("Content-Type", "text/plain").send("x"),
		];
		collections.addSession(id);
		errors.push(await remove(app, id, ada.cookie));
		for (const res of errors) {
			expectJsonError(res, res.status);
		}
		responses.push(...errors);

		for (const res of responses) {
			expectNoOwnerLeak(res, bob, ada);
			expect(res.text).not.toContain(bobs.id);
			expect(res.text).not.toContain("Bob's");
		}
	});
});

describe("AC11: two instructors acting at the same time do not see each other's writes", () => {
	it("interleaves creates and lists for two users concurrently", async () => {
		const { app, ada, bob } = await twoInstructors();
		const ops = Array.from({ length: 20 }, (_, i) => {
			const who = i % 2 === 0 ? ada : bob;
			const name = who === ada ? "ada" : "bob";
			return i % 4 < 2 ? create(app, { title: `${name} ${i}` }, who.cookie) : list(app, who.cookie);
		});
		const results = await Promise.all(ops);

		results.forEach((res, i) => {
			const name = i % 2 === 0 ? "ada" : "bob";
			const other = name === "ada" ? "bob" : "ada";
			if (i % 4 < 2) {
				expect(res.status).toBe(201);
			} else {
				const titles = strictListResponse.parse(res.body).collections.map((c) => c.title);
				expect(titles.every((t) => t.startsWith(name))).toBe(true);
				expect(titles.some((t) => t.startsWith(other))).toBe(false);
			}
		});

		const adaTitles = strictListResponse.parse((await list(app, ada.cookie).expect(200)).body).collections.map((c) => c.title);
		const bobTitles = strictListResponse.parse((await list(app, bob.cookie).expect(200)).body).collections.map((c) => c.title);
		expect(adaTitles.sort()).toEqual(["ada 0", "ada 12", "ada 16", "ada 4", "ada 8"]);
		expect(bobTitles.sort()).toEqual(["bob 1", "bob 13", "bob 17", "bob 5", "bob 9"]);
	});
});
