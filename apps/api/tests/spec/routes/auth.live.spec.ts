import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { Redis } from "ioredis";
import { eq } from "drizzle-orm";
import { users } from "@engageed/db";
import type { RateLimitConfig } from "../../../src/config";
import { createApp } from "../../../src/app";
import { createAuthService } from "../../../src/services/auth";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createRedisRateLimiter } from "../../../src/services/rate-limit";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createRedisSessionStore, sessionKey } from "../../../src/services/sessions";
import { createRedisSignInFlowStore } from "../../../src/services/sign-in-flows";
import { createUserStore } from "../../../src/services/users";
import {
	callback,
	createFakeOidc,
	DEFAULT_LIMITS,
	issuedCookie,
	signIn,
	startSignIn,
	TEST_COOKIE,
	type FakeOidc,
} from "../../support/auth";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// Integration test: the whole sign-in flow against a throwaway Postgres
// database and a key prefix of its own in the test Valkey.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("auth flow (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

describe.skipIf(!reachable)("auth flow against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:test:${randomBytes(4).toString("hex")}:`;
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	const connections: Redis[] = [];

	/** The one identity provider every replica talks to. */
	const oidc: FakeOidc = createFakeOidc();

	/** One API replica: its own connections, the shared database and Valkey. */
	function replica(limits: Partial<RateLimitConfig> = {}): Express {
		const redis = createRequestRedisConnection(redisUrl, "test");
		connections.push(redis);
		return createApp({
			health: async () => ({ healthy: true, body: { status: "ok", checks: { postgres: "ok", redis: "ok" } } }),
			auth: createAuthService({
				users: createUserStore(postgres.db),
				sessions: createRedisSessionStore(redis, { ttlSeconds: 60, keyPrefix }),
				flows: createRedisSignInFlowStore(redis, { keyPrefix }),
				oidc,
				limiter: createRedisRateLimiter(redis),
				limits: { ...DEFAULT_LIMITS, ...limits },
				keyPrefix,
			}),
			cookie: TEST_COOKIE,
			errors: { log: () => undefined },
		});
	}

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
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

	it("signs in, reads me, signs out, and refuses the old cookie", async () => {
		const app = replica();
		const subject = `subject-${randomBytes(6).toString("hex")}`;
		const email = `ada-${randomBytes(3).toString("hex")}@example.org`;

		const { id, cookie } = await signIn(app, oidc, { subject, email: email.toUpperCase(), name: "Ada" });
		const sessionId = cookie.split("=")[1];
		expect(await connections[0].exists(sessionKey(keyPrefix, sessionId))).toBe(1);

		const me = await request(app).get("/api/auth/me").set("Cookie", cookie).expect(200);
		expect(me.body).toEqual({ user: { id, email, displayName: "Ada" } });
		expect(me.text).not.toContain(subject);

		await request(app)
			.post("/api/auth/logout")
			.set("Content-Type", "application/json")
			.set("Cookie", cookie)
			.expect(204);
		expect(await connections[0].exists(sessionKey(keyPrefix, sessionId))).toBe(0);
		await request(app).get("/api/auth/me").set("Cookie", cookie).expect(401);
	});

	it("finishes on one replica a sign-in started on another, once only", async () => {
		const [one, two] = [replica(), replica()];
		const subject = `grace-${randomBytes(3).toString("hex")}`;

		const { state, flowCookie } = await startSignIn(one, "/EducatorHome/x");
		const code = oidc.authorize(state ?? "", { subject, email: `${subject}@example.org`, name: "Grace" });
		const res = await callback(two, { code, state: state ?? "" }, [flowCookie]).expect(302);

		expect(res.headers.location).toBe("/EducatorHome/x");
		const cookie = issuedCookie(res, "engageed_session") ?? "";
		await request(one).get("/api/auth/me").set("Cookie", cookie).expect(200);
		const replay = await callback(one, { code, state: state ?? "" }, [flowCookie]);
		expect(replay.headers.location).toBe("/?signInError=failed");
	});

	it("keeps one row per identity and refreshes it on later sign-ins", async () => {
		const app = replica();
		const subject = `lin-${randomBytes(3).toString("hex")}`;
		const first = await signIn(app, oidc, { subject, email: `${subject}@example.org`, name: "Lin" });

		const second = await signIn(app, oidc, { subject, email: `${subject}@new.example.org`, name: "Lin N." });

		expect(second.id).toBe(first.id);
		const rows = await postgres.db
			.select({ email: users.email, display_name: users.displayName })
			.from(users)
			.where(eq(users.oidcSubject, subject));
		expect(rows).toEqual([{ email: `${subject}@new.example.org`, display_name: "Lin N." }]);
	});

	it("holds the sign-in rate limit across two replicas sharing Valkey", async () => {
		const limits = { signInMaxPerIp: 3 };
		const [one, two] = [replica(limits), replica(limits)];
		const address = `198.51.100.${Math.floor(Math.random() * 200) + 1}`;
		const start = (app: Express) => request(app).get("/api/auth/login").set("X-Forwarded-For", address);
		// The limit counts per req.ip; trust the header for this test only.
		for (const app of [one, two]) {
			app.set("trust proxy", 1);
		}

		const toProvider = (res: { headers: Record<string, string> }) => !res.headers.location.startsWith("/?");
		expect(toProvider(await start(one))).toBe(true);
		expect(toProvider(await start(two))).toBe(true);
		expect(toProvider(await start(one))).toBe(true);

		for (const app of [one, two]) {
			const res = await start(app);
			expect(res.headers.location).toBe("/?signInError=rate_limited");
			expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
		}
	});
});
