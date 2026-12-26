import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request, { type Response } from "supertest";
import type { Express } from "express";
import type { Redis } from "ioredis";
import { z } from "zod";
import { count, eq, or } from "drizzle-orm";
import { collections, questions, sessions } from "@engageed/db";
import { collectionSchema, errorResponseSchema } from "@engageed/shared";
import { createApp } from "../../../src/app";
import { createCollectionsRouter } from "../../../src/routes/collections";
import { createAuthService } from "../../../src/services/auth";
import { createCollectionStore } from "../../../src/services/collections";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createRedisRateLimiter } from "../../../src/services/rate-limit";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createRedisSessionStore } from "../../../src/services/sessions";
import { createRedisSignInFlowStore } from "../../../src/services/sign-in-flows";
import { createUserStore } from "../../../src/services/users";
import { createFakeOidc, DEFAULT_LIMITS, TEST_COOKIE } from "../../support/auth";
import { signIn, type SignedInInstructor } from "../../support/collections";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// Acceptance tests for F4 "Collections + educator home" against real Postgres
// and Valkey: a throwaway database and a key prefix of this run's own. Each
// replica is a separate app with its own Valkey connection, as two API
// containers would be. Skipped when the services do not answer, unless
// REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("collections acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const strictCollection = collectionSchema.strict();
const strictCollectionResponse = z.object({ collection: strictCollection }).strict();
const strictListResponse = z.object({ collections: z.array(strictCollection), hasMore: z.boolean() }).strict();

const BASE = "/api/collections";
const url = (id: string) => `${BASE}/${id}`;

const list = (app: Express, cookie: string) => request(app).get(BASE).set("Cookie", cookie);
const read = (app: Express, id: string, cookie: string) => request(app).get(url(id)).set("Cookie", cookie);
const create = (app: Express, body: object, cookie: string) => request(app).post(BASE).set("Cookie", cookie).send(body);
const rename = (app: Express, id: string, body: object, cookie: string) =>
	request(app).patch(url(id)).set("Cookie", cookie).send(body);
const remove = (app: Express, id: string, cookie: string) =>
	request(app).delete(url(id)).set("Cookie", cookie).set("Content-Type", "application/json").send({});

function expectJsonError(res: Response, status: number) {
	expect(res.status, `body ${res.text}`).toBe(status);
	expect(res.type).toBe("application/json");
	expect(errorResponseSchema.strict().safeParse(res.body).success, `body ${res.text}`).toBe(true);
}

function expectNoOwnerLeak(res: Response, ...others: SignedInInstructor[]) {
	expect(res.text).not.toMatch(/owner/i);
	for (const other of others) {
		expect(res.text).not.toContain(other.id);
	}
}

describe.skipIf(!reachable)("collections acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance:${randomBytes(4).toString("hex")}:`;
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	const connections: Redis[] = [];
	// One identity provider for every replica, as in production.
	const oidc = createFakeOidc();

	function replica(): Express {
		const redis = createRequestRedisConnection(redisUrl, "acceptance");
		connections.push(redis);
		return createApp({
			health: async () => ({ healthy: true, body: { status: "ok", checks: { postgres: "ok", redis: "ok" } } }),
			auth: createAuthService({
				users: createUserStore(postgres.db),
				sessions: createRedisSessionStore(redis, { ttlSeconds: 600, keyPrefix }),
				flows: createRedisSignInFlowStore(redis, { keyPrefix }),
				oidc,
				limiter: createRedisRateLimiter(redis),
				limits: DEFAULT_LIMITS,
				keyPrefix,
			}),
			cookie: TEST_COOKIE,
			routers: [{ path: "/api/collections", router: createCollectionsRouter({ collections: createCollectionStore(postgres.db) }) }],
			errors: { log: () => undefined },
		});
	}

	const row = async (id: string) =>
		(
			await postgres.db
				.select({
					id: collections.id,
					owner_id: collections.ownerId,
					title: collections.title,
					created_at: collections.createdAt,
					updated_at: collections.updatedAt,
				})
				.from(collections)
				.where(eq(collections.id, id))
		)[0];
	const questionCount = async (collectionId: string) =>
		Number((await postgres.db.select({ n: count() }).from(questions).where(eq(questions.collectionId, collectionId)))[0].n);
	const addQuestions = async (collectionId: string, n: number) => {
		for (let i = 0; i < n; i++) {
			await postgres.db
				.insert(questions)
				.values({ collectionId, type: "io.github.m-messer.engageed.mcq", position: i, prompt: `Question ${i}`, content: { options: [] } });
		}
	};
	const addSession = async (ownerId: string, collectionId: string, status: "draft" | "live" | "ended" = "ended") => {
		const code = randomBytes(4).toString("hex").toUpperCase();
		await postgres.db.insert(sessions).values({ ownerId, collectionId, joinCode: code, status });
	};

	let one: Express;
	let two: Express;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		[one, two] = [replica(), replica()];
	});

	afterAll(async () => {
		const keys = connections[0] ? await connections[0].keys(`${keyPrefix}*`) : [];
		if (keys.length > 0) {
			await connections[0].del(...keys);
		}
		await Promise.all(connections.map((connection) => connection.quit()));
		await postgres?.close();
		await database?.drop();
	});

	it("AC1/2/10: full lifecycle across two replicas, newest first, strict shapes, 204 then 404", async () => {
		const ada = await signIn(one, oidc, "Ada");

		const first = strictCollectionResponse.parse((await create(one, { title: "  Week 1  " }, ada.cookie).expect(201)).body).collection;
		expect(first.title).toBe("Week 1");
		const second = strictCollectionResponse.parse((await create(two, { title: "Week 2" }, ada.cookie).expect(201)).body).collection;

		const listed = await list(two, ada.cookie).expect(200);
		expect(strictListResponse.parse(listed.body).collections.map((c) => c.id)).toEqual([second.id, first.id]);
		expectNoOwnerLeak(listed);
		expect(strictCollectionResponse.parse((await read(one, first.id, ada.cookie).expect(200)).body).collection).toEqual(first);

		const renamed = strictCollectionResponse.parse(
			(await rename(two, first.id, { title: " Week 1 revised " }, ada.cookie).expect(200)).body,
		).collection;
		expect(renamed).toMatchObject({ id: first.id, title: "Week 1 revised", createdAt: first.createdAt });
		expect(Date.parse(renamed.updatedAt)).toBeGreaterThan(Date.parse(first.updatedAt));
		const reordered = strictListResponse.parse((await list(one, ada.cookie).expect(200)).body).collections;
		expect(reordered.map((c) => c.id)).toEqual([first.id, second.id]);
		expect(reordered[0]).toEqual(renamed);

		// Two renames in quick succession still move updatedAt strictly forward.
		const again = strictCollectionResponse.parse((await rename(one, first.id, { title: "x" }, ada.cookie).expect(200)).body).collection;
		const thrice = strictCollectionResponse.parse((await rename(one, first.id, { title: "x" }, ada.cookie).expect(200)).body).collection;
		expect(Date.parse(again.updatedAt)).toBeGreaterThan(Date.parse(renamed.updatedAt));
		expect(Date.parse(thrice.updatedAt)).toBeGreaterThan(Date.parse(again.updatedAt));

		const deleted = await remove(two, first.id, ada.cookie);
		expect(deleted.status).toBe(204);
		expect(deleted.text).toBe("");
		expectJsonError(await read(one, first.id, ada.cookie), 404);
		expect(await row(first.id)).toBeUndefined();
	});

	it("AC3: neither instructor can read, rename or delete the other's collection; 404 identical to an unknown id", async () => {
		const ada = await signIn(one, oidc, "Ada");
		const bob = await signIn(two, oidc, "Bob");
		const adas = strictCollectionResponse.parse((await create(one, { title: "Ada's" }, ada.cookie).expect(201)).body).collection;
		const bobs = strictCollectionResponse.parse((await create(two, { title: "Bob's" }, bob.cookie).expect(201)).body).collection;

		for (const [actor, owner, theirs] of [
			[ada, bob, bobs],
			[bob, ada, adas],
		] as const) {
			const before = await row(theirs.id);
			const unknown = randomUUID();
			for (const app of [one, two]) {
				const pairs: Array<[Response, Response]> = [
					[await read(app, theirs.id, actor.cookie), await read(app, unknown, actor.cookie)],
					[await rename(app, theirs.id, { title: "Hijacked" }, actor.cookie), await rename(app, unknown, { title: "Hijacked" }, actor.cookie)],
					[await remove(app, theirs.id, actor.cookie), await remove(app, unknown, actor.cookie)],
				];
				for (const [other, missing] of pairs) {
					expectJsonError(other, 404);
					expect(other.status).toBe(missing.status);
					expect(other.text).toBe(missing.text);
				}
				const theirList = await list(app, actor.cookie).expect(200);
				expect(strictListResponse.parse(theirList.body).collections.map((c) => c.id)).not.toContain(theirs.id);
				expectNoOwnerLeak(theirList, owner);
			}
			const after = await row(theirs.id);
			expect(after).toEqual(before);
			expect(after?.owner_id).toBe(owner.id);
			expect(strictCollectionResponse.parse((await read(one, theirs.id, owner.cookie).expect(200)).body).collection).toEqual(theirs);
		}

		await remove(one, bobs.id, bob.cookie).expect(204);
		await remove(two, adas.id, ada.cookie).expect(204);
	});

	it("AC3: a not-owned collection with a session is still a 404 to the other instructor, not 409", async () => {
		const ada = await signIn(one, oidc, "Ada");
		const bob = await signIn(one, oidc, "Bob");
		const bobs = strictCollectionResponse.parse((await create(one, { title: "Bob's live" }, bob.cookie).expect(201)).body).collection;
		await addSession(bob.id, bobs.id, "live");

		const res = await remove(one, bobs.id, ada.cookie);
		expectJsonError(res, 404);
		expect(res.text).toBe((await remove(one, randomUUID(), ada.cookie)).text);
		expect(await row(bobs.id)).toBeDefined();
	});

	it("AC4: after logout on one replica, every route is 401 on the other and has no effect", async () => {
		const ada = await signIn(one, oidc, "Ada");
		const mine = strictCollectionResponse.parse((await create(one, { title: "Mine" }, ada.cookie).expect(201)).body).collection;
		const before = await row(mine.id);
		await request(one).post("/api/auth/logout").set("Cookie", ada.cookie).send({}).expect(204);

		for (const res of [
			await list(two, ada.cookie),
			await create(two, { title: "After logout" }, ada.cookie),
			await read(two, mine.id, ada.cookie),
			await rename(two, mine.id, { title: "After logout" }, ada.cookie),
			await remove(two, mine.id, ada.cookie),
		]) {
			expectJsonError(res, 401);
		}
		expect(await row(mine.id)).toEqual(before);
		expect(await postgres.db.select({ id: collections.id }).from(collections).where(eq(collections.title, "After logout"))).toEqual([]);
	});

	it("AC5: the 200/201 boundary and control characters hold against the database", async () => {
		const ada = await signIn(one, oidc, "Ada");
		const ok = await create(one, { title: "a".repeat(200) }, ada.cookie).expect(201);
		expect(strictCollectionResponse.parse(ok.body).collection.title).toHaveLength(200);
		for (const title of ["b".repeat(201), "", "   ", "a\nb", "a\u0000b", "a b"]) {
			expectJsonError(await create(one, { title }, ada.cookie), 400);
		}
		expectJsonError(await create(one, { title: 7 }, ada.cookie), 400);
		const ids = strictListResponse.parse((await list(one, ada.cookie).expect(200)).body).collections;
		expect(ids).toHaveLength(1);
	});

	it("AC6: body fields cannot choose the id, owner or timestamps", async () => {
		const ada = await signIn(one, oidc, "Ada");
		const bob = await signIn(one, oidc, "Bob");
		const chosenId = randomUUID();
		const longAgo = "2000-01-01T00:00:00.000Z";
		const res = await create(
			one,
			{ title: "Owned", id: chosenId, ownerId: bob.id, owner_id: bob.id, createdAt: longAgo, updatedAt: longAgo },
			ada.cookie,
		);
		expect([201, 400]).toContain(res.status);
		expect(await row(chosenId)).toBeUndefined();
		const owned = await postgres.db
			.select({ owner_id: collections.ownerId, created_at: collections.createdAt })
			.from(collections)
			.where(or(eq(collections.ownerId, ada.id), eq(collections.ownerId, bob.id)));
		expect(owned.every((r) => r.owner_id === ada.id)).toBe(true);
		expect(owned.every((r) => new Date(r.created_at).getFullYear() > 2000)).toBe(true);

		if (res.status === 201) {
			const made = strictCollectionResponse.parse(res.body).collection;
			const patched = await rename(one, made.id, { title: "Moved?", ownerId: bob.id, owner_id: bob.id, id: chosenId, createdAt: longAgo }, ada.cookie);
			expect([200, 400]).toContain(patched.status);
			const after = await row(made.id);
			expect(after?.owner_id).toBe(ada.id);
			expect(after?.created_at.toISOString()).toBe(made.createdAt);
			expect(await row(chosenId)).toBeUndefined();
			expectJsonError(await read(one, made.id, bob.cookie), 404);
		}
	});

	it("AC7: non-UUID ids are 404 JSON from Postgres-backed routes, never 500", async () => {
		const ada = await signIn(one, oidc, "Ada");
		const real = strictCollectionResponse.parse((await create(one, { title: "Real" }, ada.cookie).expect(201)).body).collection;
		for (const id of ["abc", "1", "..%2Fx", "a".repeat(2000), `${real.id}x`, `${real.id}%20`, `${real.id}%00`, "%27%3B--"]) {
			expectJsonError(await read(one, id, ada.cookie), 404);
			expectJsonError(await rename(one, id, { title: "Changed" }, ada.cookie), 404);
			expectJsonError(await remove(one, id, ada.cookie), 404);
		}
		expect((await row(real.id))?.title).toBe("Real");
	});

	it("AC8: non-JSON state-changing requests change nothing in the database", async () => {
		const ada = await signIn(one, oidc, "Ada");
		const mine = strictCollectionResponse.parse((await create(one, { title: "Mine" }, ada.cookie).expect(201)).body).collection;
		const before = await row(mine.id);
		for (const res of [
			await request(one).post(BASE).set("Cookie", ada.cookie).set("Content-Type", "text/plain").send('{"title":"Smuggled"}'),
			await request(one).patch(url(mine.id)).set("Cookie", ada.cookie).set("Content-Type", "application/x-www-form-urlencoded").send("title=Smuggled"),
			await request(one).delete(url(mine.id)).set("Cookie", ada.cookie),
		]) {
			expect(res.status).toBeGreaterThanOrEqual(400);
			expect(res.status).toBeLessThan(500);
			expectJsonError(res, res.status);
		}
		expect(await row(mine.id)).toEqual(before);
		expect(await postgres.db.select({ id: collections.id }).from(collections).where(eq(collections.title, "Smuggled"))).toEqual([]);
	});

	// F6 rule 14 replaced "a collection with any session cannot be deleted":
	// only a session that has not ended (live, or the never-produced draft) keeps it.
	it("AC9: deleting removes the questions and ended sessions; a session that has not ended makes it 409 and keeps collection and questions", async () => {
		const ada = await signIn(one, oidc, "Ada");
		const plain = strictCollectionResponse.parse((await create(one, { title: "Plain" }, ada.cookie).expect(201)).body).collection;
		await addQuestions(plain.id, 3);
		expect(await questionCount(plain.id)).toBe(3);
		await remove(one, plain.id, ada.cookie).expect(204);
		expect(await row(plain.id)).toBeUndefined();
		expect(await questionCount(plain.id)).toBe(0);

		const ended = strictCollectionResponse.parse((await create(one, { title: "Used ended" }, ada.cookie).expect(201)).body).collection;
		await addQuestions(ended.id, 2);
		await addSession(ada.id, ended.id, "ended");
		await addSession(ada.id, ended.id, "ended");
		await remove(two, ended.id, ada.cookie).expect(204);
		expect(await row(ended.id)).toBeUndefined();
		expect(await questionCount(ended.id)).toBe(0);
		expect(await postgres.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.collectionId, ended.id))).toEqual([]);

		for (const status of ["draft", "live"] as const) {
			const used = strictCollectionResponse.parse((await create(one, { title: `Used ${status}` }, ada.cookie).expect(201)).body).collection;
			await addQuestions(used.id, 2);
			await addSession(ada.id, used.id, status);
			const before = await row(used.id);

			const res = await remove(two, used.id, ada.cookie);
			expectJsonError(res, 409);
			expect(res.body.error).toMatch(/\S/);
			expect(await row(used.id)).toEqual(before);
			expect(await questionCount(used.id)).toBe(2);
			expect(strictCollectionResponse.parse((await read(one, used.id, ada.cookie).expect(200)).body).collection.title).toBe(`Used ${status}`);
		}
	});

	it("AC11: interleaved creates and lists by two instructors on two replicas stay separate", async () => {
		const ada = await signIn(one, oidc, "Ada");
		const bob = await signIn(two, oidc, "Bob");
		const apps = [one, two];
		const ops = Array.from({ length: 24 }, (_, i) => {
			const who = i % 2 === 0 ? ada : bob;
			const name = who === ada ? "ada" : "bob";
			const app = apps[Math.floor(i / 2) % 2];
			return i % 4 < 2 ? create(app, { title: `${name} ${i}` }, who.cookie) : list(app, who.cookie);
		});
		const results = await Promise.all(ops);
		results.forEach((res, i) => {
			const name = i % 2 === 0 ? "ada" : "bob";
			if (i % 4 < 2) {
				expect(res.status).toBe(201);
			} else {
				expect(res.status).toBe(200);
				const titles = strictListResponse.parse(res.body).collections.map((c) => c.title);
				expect(titles.every((t) => t.startsWith(`${name} `))).toBe(true);
				expectNoOwnerLeak(res, name === "ada" ? bob : ada);
			}
		});
		const adaTitles = strictListResponse.parse((await list(two, ada.cookie).expect(200)).body).collections.map((c) => c.title);
		const bobTitles = strictListResponse.parse((await list(one, bob.cookie).expect(200)).body).collections.map((c) => c.title);
		expect(adaTitles).toHaveLength(6);
		expect(bobTitles).toHaveLength(6);
		expect(adaTitles.every((t) => t.startsWith("ada "))).toBe(true);
		expect(bobTitles.every((t) => t.startsWith("bob "))).toBe(true);
	});
});
