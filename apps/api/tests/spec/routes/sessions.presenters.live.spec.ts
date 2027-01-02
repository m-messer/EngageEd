import { randomBytes } from "node:crypto";
import type { Express } from "express";
import type { Redis } from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServerRegistry } from "@engageed/plugin-sdk/server";
import { mcqServerPlugin } from "@engageed/plugins";
import { collections, databaseNow, sessions } from "@engageed/db";
import { JOIN_CODE_ALPHABET, presenterCodeResponseSchema, presenterCountResponseSchema } from "@engageed/shared";
import { createPresentersRouter } from "../../../src/routes/presenters";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createPresenterScreenService } from "../../../src/services/presenter-screen";
import { createPresenterStore } from "../../../src/services/presenters";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createMemoryRateLimiter } from "../../support/auth";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { TEST_PARTICIPANT_TOKEN } from "../../support/participants";
import { createPluginApp } from "../../support/plugins";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// The owner's count of a session's projectors, through the sessions and
// presenters routers over the real store (ADR-017): a device that pairs twice
// with its cookie counts once. Skipped when Postgres or Valkey does not
// answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

/** A join code of the alphabet, as the session's schema asks. */
const newJoinCode = () => [...randomBytes(6)].map((byte) => JOIN_CODE_ALPHABET[byte % JOIN_CODE_ALPHABET.length]).join("");

describe.skipIf(!reachable && !servicesRequired)("GET /api/sessions/:sessionId/presenters after pairing, against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:test:sessions-presenters-route:${randomBytes(4).toString("hex")}:`;
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let redis: Redis;
	let app: Express;
	let ada: SignedInInstructor;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = createRequestRedisConnection(redisUrl, "sessions-presenters-route-spec");
		const presenters = createPresenterStore(postgres.db, { redis, keyPrefix });
		const built = createPluginApp({
			postgres,
			registry: createServerRegistry([mcqServerPlugin]),
			sessionsRouter: () => ({ presenters }),
			routers: (shared) => [
				{
					path: "/api/presenters",
					router: createPresentersRouter({
						presenters,
						screens: createPresenterScreenService(shared.db, { registry: shared.registry, resultsQueue: shared.resultsQueue, log: shared.log }),
						limiter: createMemoryRateLimiter(),
						limits: { joinMaxPerIp: 1000, joinWindowSeconds: 300 },
						participantToken: TEST_PARTICIPANT_TOKEN,
						cookie: { secure: false },
						keyPrefix,
					}),
				},
			],
		});
		app = built.app;
		ada = await signIn(app, built.oidc, "Ada");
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

	/** A live session of a new collection of Ada's. */
	async function liveSession() {
		const [{ id: collectionId }] = await postgres.db.insert(collections).values({ ownerId: ada.id, title: "Week 12" }).returning({ id: collections.id });
		const [row] = await postgres.db
			.insert(sessions)
			.values({ ownerId: ada.id, collectionId, joinCode: newJoinCode(), status: "live", startedAt: databaseNow() })
			.returning({ id: sessions.id });
		return row.id;
	}

	async function newCode(sessionId: string) {
		const issued = await request(app).post(`/api/sessions/${sessionId}/presenter-codes`).set("Cookie", ada.cookie).send({});
		expect(issued.status, issued.text).toBe(201);
		return presenterCodeResponseSchema.parse(issued.body).code;
	}

	it("counts a device that paired twice with one cookie jar once", async () => {
		const sessionId = await liveSession();
		const device = request.agent(app);
		for (let pairing = 0; pairing < 2; pairing++) {
			const res = await device.post("/api/presenters").send({ code: await newCode(sessionId) });
			expect(res.status, res.text).toBe(204);
		}

		const counted = await request(app).get(`/api/sessions/${sessionId}/presenters`).set("Cookie", ada.cookie);

		expect(counted.status, counted.text).toBe(200);
		expect(presenterCountResponseSchema.parse(counted.body)).toEqual({ count: 1 });
	});
});
