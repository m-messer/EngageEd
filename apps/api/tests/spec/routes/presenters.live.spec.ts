import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import type { Express } from "express";
import type { Redis } from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServerRegistry } from "@engageed/plugin-sdk/server";
import { mcqServerPlugin } from "@engageed/plugins";
import { collections, databaseNow, sessionPresenters, sessions, users } from "@engageed/db";
import { INVALID_PRESENTER_CODE, JOIN_CODE_ALPHABET } from "@engageed/shared";
import { createPresentersRouter, NOT_PAIRED, PRESENTER_COOKIE_NAME } from "../../../src/routes/presenters";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createPresenterScreenService } from "../../../src/services/presenter-screen";
import { createPresenterStore, type PresenterStore } from "../../../src/services/presenters";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createMemoryRateLimiter, createTestApp, issuedCookie } from "../../support/auth";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// A device that pairs again, through the presenters router over the real
// store and screen service (ADR-017): its old row is revoked, so the session
// counts the device once. Skipped when Postgres or Valkey does not answer,
// unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

/** A join code of the alphabet, as the screen's schema asks. */
const newJoinCode = () => [...randomBytes(6)].map((byte) => JOIN_CODE_ALPHABET[byte % JOIN_CODE_ALPHABET.length]).join("");

const TOKEN = { secret: "route-live-test-participant-secret-0123456789", ttlSeconds: 600 };

describe.skipIf(!reachable && !servicesRequired)("POST /api/presenters from a paired device, against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:test:presenters-route:${randomBytes(4).toString("hex")}:`;
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let redis: Redis;
	let presenters: PresenterStore;
	let app: Express;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = createRequestRedisConnection(redisUrl, "presenters-route-spec");
		presenters = createPresenterStore(postgres.db, { redis, keyPrefix });
		const screens = createPresenterScreenService(postgres.db, {
			registry: createServerRegistry([mcqServerPlugin]),
			resultsQueue: { notify: async () => {}, version: async () => 0 },
			log: () => undefined,
		});
		const router = createPresentersRouter({
			presenters,
			screens,
			limiter: createMemoryRateLimiter(),
			limits: { joinMaxPerIp: 1000, joinWindowSeconds: 300 },
			participantToken: TOKEN,
			cookie: { secure: false },
			keyPrefix,
		});
		app = createTestApp({ routers: [{ path: "/api/presenters", router }] }).app;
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

	/** A live session of a new instructor's collection, and that instructor. */
	async function liveSession() {
		const [{ id: ownerId }] = await postgres.db
			.insert(users)
			.values({ oidcIssuer: "https://idp.example.test", oidcSubject: randomUUID(), email: `${randomUUID()}@example.org`, displayName: "Ada" })
			.returning({ id: users.id });
		const [{ id: collectionId }] = await postgres.db.insert(collections).values({ ownerId, title: "Week 12" }).returning({ id: collections.id });
		const [row] = await postgres.db
			.insert(sessions)
			.values({ ownerId, collectionId, joinCode: newJoinCode(), status: "live", startedAt: databaseNow() })
			.returning({ id: sessions.id });
		return { ownerId, sessionId: row.id };
	}

	const unrevokedOf = async (sessionId: string) =>
		postgres.db
			.select({ id: sessionPresenters.id })
			.from(sessionPresenters)
			.where(and(eq(sessionPresenters.sessionId, sessionId), isNull(sessionPresenters.revokedAt)));

	/** Pairs with a new code of the session, sending `cookie` when given; the presenter cookie it sets. */
	async function pairWith(session: { ownerId: string; sessionId: string }, cookie?: string) {
		const { code } = await presenters.createCode(session.ownerId, session.sessionId);
		const req = request(app).post("/api/presenters");
		if (cookie !== undefined) {
			req.set("Cookie", cookie);
		}
		const res = await req.send({ code });
		expect(res.status, res.text).toBe(204);
		const issued = issuedCookie(res, PRESENTER_COOKIE_NAME);
		expect(issued).toBeDefined();
		return issued ?? "";
	}

	const screenWith = (cookie: string) => request(app).get("/api/presenters/me/screen").set("Cookie", cookie);

	it("revokes the device's old row when it pairs again with its cookie, so the session counts one projector", async () => {
		const session = await liveSession();
		const first = await pairWith(session);

		const second = await pairWith(session, first);

		expect(await unrevokedOf(session.sessionId)).toHaveLength(1);
		const old = await screenWith(first);
		expect(old.status, old.text).toBe(401);
		expect(old.body.error).toBe(NOT_PAIRED);
		expect((await screenWith(second)).status).toBe(200);
	});

	it("revokes the old row of another session: it is the same device", async () => {
		const before = await liveSession();
		const after = await liveSession();
		const first = await pairWith(before);

		await pairWith(after, first);

		expect(await unrevokedOf(before.sessionId)).toHaveLength(0);
		expect((await screenWith(first)).status).toBe(401);
	});

	it("keeps the old row when the pairing fails", async () => {
		const session = await liveSession();
		const first = await pairWith(session);

		const refused = await request(app).post("/api/presenters").set("Cookie", first).send({ code: "ABCDEFGH" });

		expect(refused.status).toBe(400);
		expect(refused.body.error).toBe(INVALID_PRESENTER_CODE);
		expect(await unrevokedOf(session.sessionId)).toHaveLength(1);
		const kept = await screenWith(first);
		expect(kept.status, kept.text).toBe(200);
	});
});
