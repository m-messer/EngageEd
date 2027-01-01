import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { collections, databaseNow, schema, sessionPresenters, sessions, users } from "@engageed/db";
import { PRESENTER_CODE_ALPHABET, PRESENTER_CODE_LENGTH, PRESENTER_CODE_TTL_SECONDS } from "@engageed/shared";
import { DependencyUnavailableError } from "../../../src/services/errors";
import { SessionEndedError, SessionNotFoundError } from "../../../src/services/live-sessions";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createPresenterStore } from "../../../src/services/presenters";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { brokenRedis } from "../../support/previews";
import {
	closedPort,
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// Integration test of the presenter store (ADR-017): creates and drops a
// throwaway database and keeps to its own key prefix in Valkey's shared
// database. The routes are in tests/spec/acceptance/presenter-pairing.live.spec.ts.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");

describe("createPresenterStore when its services are unreachable", () => {
	it("throws DependencyUnavailableError when Postgres is down", async () => {
		const postgres = createPostgres(`postgres://u:p@127.0.0.1:${await closedPort()}/db`);
		const store = createPresenterStore(postgres.db, { redis: brokenRedis() });
		try {
			const error = await store.createCode(randomUUID(), randomUUID()).catch((failure: unknown) => failure);
			expect(error).toBeInstanceOf(DependencyUnavailableError);
		} finally {
			await postgres.close();
		}
	});

	it("throws DependencyUnavailableError from disconnect and count when Postgres is down", async () => {
		const postgres = createPostgres(`postgres://u:p@127.0.0.1:${await closedPort()}/db`);
		const store = createPresenterStore(postgres.db, { redis: brokenRedis() });
		try {
			for (const call of [store.disconnect(randomUUID(), randomUUID()), store.count(randomUUID(), randomUUID())]) {
				const error = await call.catch((failure: unknown) => failure);
				expect(error).toBeInstanceOf(DependencyUnavailableError);
				expect((error as DependencyUnavailableError).dependency).toBe("postgres");
			}
		} finally {
			await postgres.close();
		}
	});

	it("throws DependencyUnavailableError when Valkey is down, before Postgres is asked", async () => {
		const postgres = createPostgres(`postgres://u:p@127.0.0.1:${await closedPort()}/db`);
		const store = createPresenterStore(postgres.db, { redis: brokenRedis() });
		try {
			const error = await store.pair("ABCDEFGH").catch((failure: unknown) => failure);
			expect(error).toBeInstanceOf(DependencyUnavailableError);
			expect((error as DependencyUnavailableError).dependency).toBe("valkey");
		} finally {
			await postgres.close();
		}
	});
});

describe.skipIf(!reachable && !servicesRequired)("createPresenterStore against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:test:presenters:${randomBytes(4).toString("hex")}:`;
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let redis: Redis;

	/** A session of a new instructor's collection, and that instructor. */
	async function session(status: "draft" | "live" | "ended" = "live") {
		const [{ id: ownerId }] = await postgres.db
			.insert(users)
			.values({ oidcIssuer: "https://idp.example.test", oidcSubject: randomUUID(), email: `${randomUUID()}@example.org`, displayName: "Ada" })
			.returning({ id: users.id });
		const [{ id: collectionId }] = await postgres.db.insert(collections).values({ ownerId, title: "Week 12" }).returning({ id: collections.id });
		const [row] = await postgres.db
			.insert(sessions)
			.values({
				ownerId,
				collectionId,
				joinCode: randomBytes(3).toString("hex").toUpperCase(),
				status,
				startedAt: databaseNow(),
				endedAt: status === "ended" ? databaseNow() : null,
			})
			.returning({ id: sessions.id });
		return { ownerId, sessionId: row.id };
	}

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = createRequestRedisConnection(redisUrl, "presenters-spec");
	});

	afterAll(async () => {
		const keys = redis ? await redis.keys(`${keyPrefix}*`) : [];
		if (keys.length > 0) {
			await redis.del(...keys);
		}
		await redis?.quit();
		await postgres?.close();
		await database?.drop();
	});

	const store = (codeTtlSeconds?: number) =>
		createPresenterStore(postgres.db, { redis, keyPrefix, ...(codeTtlSeconds === undefined ? {} : { codeTtlSeconds }) });

	describe("createCode", () => {
		it("gives the owner of a live session a code of the alphabet, expiring after PRESENTER_CODE_TTL_SECONDS", async () => {
			const { ownerId, sessionId } = await session();
			const before = Date.now();

			const { code, expiresAt } = await store().createCode(ownerId, sessionId);

			expect(code).toHaveLength(PRESENTER_CODE_LENGTH);
			expect(code.split("").every((character) => PRESENTER_CODE_ALPHABET.includes(character))).toBe(true);
			expect(expiresAt.getTime()).toBeGreaterThanOrEqual(before + PRESENTER_CODE_TTL_SECONDS * 1000);
			expect(expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + PRESENTER_CODE_TTL_SECONDS * 1000);
		});

		it("keeps the code's digest under the prefix, naming the session, and never the code", async () => {
			const { ownerId, sessionId } = await session();

			const { code } = await store().createCode(ownerId, sessionId);

			const key = `${keyPrefix}presenter:code:${sha256Hex(code)}`;
			expect(await redis.get(key)).toBe(sessionId);
			const ttl = await redis.pttl(key);
			expect(ttl).toBeGreaterThan(0);
			expect(ttl).toBeLessThanOrEqual(PRESENTER_CODE_TTL_SECONDS * 1000);
			const list = `${keyPrefix}presenter:codes:${sessionId}`;
			expect(await redis.lrange(list, 0, -1)).toEqual([sha256Hex(code)]);
			expect(await redis.pttl(list)).toBeGreaterThan(0);
		});

		it("throws SessionNotFoundError for another instructor's session, an unknown one, a non-UUID and a draft", async () => {
			const { sessionId } = await session();
			const { ownerId: draftOwner, sessionId: draft } = await session("draft");
			const { ownerId: stranger } = await session();

			for (const [ownerId, id] of [
				[stranger, sessionId],
				[stranger, randomUUID()],
				[stranger, "not-a-uuid"],
				[draftOwner, draft],
			]) {
				await expect(store().createCode(ownerId, id)).rejects.toBeInstanceOf(SessionNotFoundError);
			}
		});

		it("throws SessionEndedError for the owner's ended session", async () => {
			const { ownerId, sessionId } = await session("ended");

			await expect(store().createCode(ownerId, sessionId)).rejects.toBeInstanceOf(SessionEndedError);
		});

		it("counts only unused codes towards the three a session keeps", async () => {
			const { ownerId, sessionId } = await session();
			const presenters = store();
			const first = (await presenters.createCode(ownerId, sessionId)).code;
			const second = (await presenters.createCode(ownerId, sessionId)).code;
			const third = (await presenters.createCode(ownerId, sessionId)).code;
			expect(await presenters.pair(third)).toBeDefined();

			const fourth = (await presenters.createCode(ownerId, sessionId)).code;
			const fifth = (await presenters.createCode(ownerId, sessionId)).code;

			expect(await presenters.pair(first)).toBeUndefined();
			for (const code of [second, fourth, fifth]) {
				expect(await presenters.pair(code)).toBeDefined();
			}
		});
	});

	describe("pair", () => {
		it("uses up the code and gives a new unrevoked row of its session, once", async () => {
			const { ownerId, sessionId } = await session();
			const presenters = store();
			const { code } = await presenters.createCode(ownerId, sessionId);

			const claims = await presenters.pair(code);

			expect(claims?.sessionId).toBe(sessionId);
			const rows = await postgres.db.select().from(sessionPresenters).where(eq(sessionPresenters.sessionId, sessionId));
			expect(rows.map((row) => ({ id: row.id, revokedAt: row.revokedAt }))).toEqual([{ id: claims?.presenterId, revokedAt: null }]);
			expect(await presenters.pair(code)).toBeUndefined();
			expect(await redis.exists(`${keyPrefix}presenter:code:${sha256Hex(code)}`)).toBe(0);
		});

		it("refuses a code whose session ended after it was given, and adds no row", async () => {
			const { ownerId, sessionId } = await session();
			const presenters = store();
			const { code } = await presenters.createCode(ownerId, sessionId);
			await postgres.db.update(sessions).set({ status: "ended", endedAt: databaseNow() }).where(eq(sessions.id, sessionId));

			expect(await presenters.pair(code)).toBeUndefined();
			expect(await postgres.db.select().from(sessionPresenters).where(eq(sessionPresenters.sessionId, sessionId))).toEqual([]);
		});

		it("refuses a code no one was given", async () => {
			expect(await store().pair("ABCDEFGH")).toBeUndefined();
		});

		/** Each row of the session, as id and whether it is revoked. */
		const rowsOf = async (sessionId: string) =>
			(await postgres.db.select().from(sessionPresenters).where(eq(sessionPresenters.sessionId, sessionId))).map((row) => ({
				id: row.id,
				revoked: row.revokedAt !== null,
			}));

		it("revokes the row a device replaces when it pairs again, so the session counts the device once", async () => {
			const { ownerId, sessionId } = await session();
			const presenters = store();
			const first = await presenters.pair((await presenters.createCode(ownerId, sessionId)).code);

			const second = await presenters.pair((await presenters.createCode(ownerId, sessionId)).code, first);

			expect(second?.sessionId).toBe(sessionId);
			const rows = await rowsOf(sessionId);
			expect(rows).toHaveLength(2);
			expect(rows).toEqual(
				expect.arrayContaining([
					{ id: first?.presenterId, revoked: true },
					{ id: second?.presenterId, revoked: false },
				]),
			);
		});

		it("revokes the replaced row of another session too: it is the same device", async () => {
			const before = await session();
			const after = await session();
			const presenters = store();
			const first = await presenters.pair((await presenters.createCode(before.ownerId, before.sessionId)).code);

			await presenters.pair((await presenters.createCode(after.ownerId, after.sessionId)).code, first);

			expect(await rowsOf(before.sessionId)).toEqual([{ id: first?.presenterId, revoked: true }]);
		});

		it("revokes nothing when the pairing fails: a wrong code, or one whose session has ended", async () => {
			const { ownerId, sessionId } = await session();
			const ending = await session();
			const presenters = store();
			const first = await presenters.pair((await presenters.createCode(ownerId, sessionId)).code);
			const { code: ofEnded } = await presenters.createCode(ending.ownerId, ending.sessionId);
			await postgres.db.update(sessions).set({ status: "ended", endedAt: databaseNow() }).where(eq(sessions.id, ending.sessionId));

			expect(await presenters.pair("ABCDEFGH", first)).toBeUndefined();
			expect(await presenters.pair(ofEnded, first)).toBeUndefined();

			expect(await rowsOf(sessionId)).toEqual([{ id: first?.presenterId, revoked: false }]);
		});

		it("leaves an already revoked row's revocation time as it was", async () => {
			const { ownerId, sessionId } = await session();
			const presenters = store();
			const first = await presenters.pair((await presenters.createCode(ownerId, sessionId)).code);
			const revokedAt = new Date("2026-12-01T10:00:00.000Z");
			await postgres.db.update(sessionPresenters).set({ revokedAt }).where(eq(sessionPresenters.id, first?.presenterId ?? ""));

			await presenters.pair((await presenters.createCode(ownerId, sessionId)).code, first);

			const [row] = await postgres.db.select().from(sessionPresenters).where(eq(sessionPresenters.id, first?.presenterId ?? ""));
			expect(row.revokedAt).toEqual(revokedAt);
		});
	});

	/** Pairs `howMany` projectors with the owner's session through codes, and gives their row ids. */
	async function pairMany(ownerId: string, sessionId: string, howMany: number) {
		const presenters = store();
		const ids: string[] = [];
		for (let index = 0; index < howMany; index++) {
			const { code } = await presenters.createCode(ownerId, sessionId);
			const claims = await presenters.pair(code);
			ids.push(claims?.presenterId ?? "");
		}
		return ids;
	}

	const revokedAtOf = async (sessionId: string) =>
		Object.fromEntries(
			(await postgres.db.select().from(sessionPresenters).where(eq(sessionPresenters.sessionId, sessionId))).map((row) => [
				row.id,
				row.revokedAt?.getTime() ?? null,
			]),
		);

	describe("disconnect", () => {
		it("revokes every unrevoked row of the owner's session and gives their ids, leaving another session's rows alone", async () => {
			const { ownerId, sessionId } = await session();
			const neighbour = await session();
			const ids = await pairMany(ownerId, sessionId, 2);
			const [neighbourId] = await pairMany(neighbour.ownerId, neighbour.sessionId, 1);

			const revoked = await store().disconnect(ownerId, sessionId);

			expect([...revoked].sort()).toEqual([...ids].sort());
			expect(Object.values(await revokedAtOf(sessionId)).every((time) => time !== null)).toBe(true);
			expect(await revokedAtOf(neighbour.sessionId)).toEqual({ [neighbourId]: null });
		});

		it("keeps the time of a row already revoked and gives only the rows it revoked; a second call gives none", async () => {
			const { ownerId, sessionId } = await session();
			const [earlier, later] = await pairMany(ownerId, sessionId, 2);
			const long = new Date("2026-06-01T09:00:00.000Z");
			await postgres.db.update(sessionPresenters).set({ revokedAt: long }).where(eq(sessionPresenters.id, earlier));

			expect(await store().disconnect(ownerId, sessionId)).toEqual([later]);
			const after = await revokedAtOf(sessionId);
			expect(after[earlier]).toBe(long.getTime());
			expect(after[later]).not.toBeNull();

			expect(await store().disconnect(ownerId, sessionId)).toEqual([]);
			expect(await revokedAtOf(sessionId)).toEqual(after);
		});

		it("gives none for the owner's session with no projectors, and allows an ended session", async () => {
			const { ownerId, sessionId } = await session();
			const [presenterId] = await pairMany(ownerId, sessionId, 1);
			await postgres.db.update(sessions).set({ status: "ended", endedAt: databaseNow() }).where(eq(sessions.id, sessionId));
			const empty = await session("ended");

			expect(await store().disconnect(ownerId, sessionId)).toEqual([presenterId]);
			expect(await store().disconnect(empty.ownerId, empty.sessionId)).toEqual([]);
		});

		it("throws SessionNotFoundError for another instructor's session, an unknown one, a non-UUID and a draft, revoking nothing", async () => {
			const { ownerId, sessionId } = await session();
			const [presenterId] = await pairMany(ownerId, sessionId, 1);
			const { ownerId: draftOwner, sessionId: draft } = await session("draft");
			const { ownerId: stranger } = await session();

			for (const [caller, id] of [
				[stranger, sessionId],
				[stranger, randomUUID()],
				[stranger, "not-a-uuid"],
				[draftOwner, draft],
			]) {
				await expect(store().disconnect(caller, id)).rejects.toBeInstanceOf(SessionNotFoundError);
			}
			expect(await revokedAtOf(sessionId)).toEqual({ [presenterId]: null });
		});
		it("deletes the session's unused codes and its list of them, so none pairs after; another session's codes still pair", async () => {
			const { ownerId, sessionId } = await session();
			const neighbour = await session();
			const presenters = store();
			const { code: used } = await presenters.createCode(ownerId, sessionId);
			const { code: unused } = await presenters.createCode(ownerId, sessionId);
			const { code: neighbours } = await presenters.createCode(neighbour.ownerId, neighbour.sessionId);
			expect(await presenters.pair(used)).toBeDefined();

			await presenters.disconnect(ownerId, sessionId);

			expect(await redis.exists(`${keyPrefix}presenter:code:${sha256Hex(unused)}`)).toBe(0);
			expect(await redis.exists(`${keyPrefix}presenter:codes:${sessionId}`)).toBe(0);
			expect(await presenters.pair(unused)).toBeUndefined();
			expect(await presenters.pair(neighbours)).toBeDefined();
		});

		it("keeps the revocation and throws DependencyUnavailableError when Valkey fails as the codes are deleted", async () => {
			const { ownerId, sessionId } = await session();
			const [presenterId] = await pairMany(ownerId, sessionId, 1);
			const failingEval = new Proxy(redis, {
				get: (target, property, receiver) =>
					property === "eval" ? () => Promise.reject(new Error("valkey is down")) : Reflect.get(target, property, receiver),
			});
			const presenters = createPresenterStore(postgres.db, { redis: failingEval, keyPrefix });

			const error = await presenters.disconnect(ownerId, sessionId).catch((failure: unknown) => failure);

			expect(error).toBeInstanceOf(DependencyUnavailableError);
			expect((error as DependencyUnavailableError).dependency).toBe("valkey");
			expect((await revokedAtOf(sessionId))[presenterId]).not.toBeNull();
		});

		it("waits for a pairing that holds the session row, then revokes the row it inserted", async () => {
			const { ownerId, sessionId } = await session();
			const pairing = await postgres.db.$client.connect();
			const pairingDb = drizzle(pairing, { schema });
			try {
				// What pair does once it has used up a code, held open across the
				// disconnect below, so it cannot be a db.transaction callback.
				await pairingDb.execute(sql`begin`);
				await pairingDb.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, sessionId)).for("share");
				let settled = false;
				const disconnecting = store()
					.disconnect(ownerId, sessionId)
					.finally(() => {
						settled = true;
					});
				// Let the disconnect reach the session row the pairing holds.
				await new Promise((resolve) => setTimeout(resolve, 200));
				expect(settled).toBe(false);
				const [inserted] = await pairingDb.insert(sessionPresenters).values({ sessionId }).returning({ id: sessionPresenters.id });
				await pairingDb.execute(sql`commit`);

				expect(await disconnecting).toEqual([inserted.id]);
				const unrevoked = await postgres.db
					.select({ id: sessionPresenters.id })
					.from(sessionPresenters)
					.where(and(eq(sessionPresenters.sessionId, sessionId), isNull(sessionPresenters.revokedAt)));
				expect(unrevoked).toEqual([]);
			} finally {
				// Never hand the pool a connection still holding the session row, had an expectation failed before the commit.
				await pairingDb.execute(sql`rollback`).catch(() => undefined);
				pairing.release();
			}
		});
	});

	describe("count", () => {
		it("counts the unrevoked rows of the owner's session only: 0, then 2, then 1 once one is revoked", async () => {
			const { ownerId, sessionId } = await session();
			const neighbour = await session();
			expect(await store().count(ownerId, sessionId)).toBe(0);
			const [first] = await pairMany(ownerId, sessionId, 2);
			await pairMany(neighbour.ownerId, neighbour.sessionId, 1);

			expect(await store().count(ownerId, sessionId)).toBe(2);
			await postgres.db.update(sessionPresenters).set({ revokedAt: new Date() }).where(eq(sessionPresenters.id, first));
			expect(await store().count(ownerId, sessionId)).toBe(1);
		});

		it("counts an ended session's rows", async () => {
			const { ownerId, sessionId } = await session();
			await pairMany(ownerId, sessionId, 1);
			await postgres.db.update(sessions).set({ status: "ended", endedAt: databaseNow() }).where(eq(sessions.id, sessionId));

			expect(await store().count(ownerId, sessionId)).toBe(1);
		});

		it("throws SessionNotFoundError for another instructor's session, an unknown one, a non-UUID and a draft", async () => {
			const { sessionId } = await session();
			const { ownerId: draftOwner, sessionId: draft } = await session("draft");
			const { ownerId: stranger } = await session();

			for (const [caller, id] of [
				[stranger, sessionId],
				[stranger, randomUUID()],
				[stranger, "not-a-uuid"],
				[draftOwner, draft],
			]) {
				await expect(store().count(caller, id)).rejects.toBeInstanceOf(SessionNotFoundError);
			}
		});
	});
});
