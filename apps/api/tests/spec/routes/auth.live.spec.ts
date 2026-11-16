import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { Redis } from "ioredis";
import { createApp } from "../../../src/app";
import { createAuthService } from "../../../src/services/auth";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createRedisRateLimiter } from "../../../src/services/rate-limit";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createRedisSessionStore, sessionKey } from "../../../src/services/sessions";
import { createUserStore } from "../../../src/services/users";
import { DEFAULT_LIMITS, fastPasswords, TEST_COOKIE } from "../../support/auth";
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

	/** One API replica: its own connections, the shared database and Valkey. */
	function replica(): Express {
		const redis = createRequestRedisConnection(redisUrl, "test");
		connections.push(redis);
		return createApp({
			health: async () => ({ healthy: true, body: { status: "ok", checks: { postgres: "ok", redis: "ok" } } }),
			auth: createAuthService({
				users: createUserStore(postgres.db),
				sessions: createRedisSessionStore(redis, { ttlSeconds: 60, keyPrefix }),
				limiter: createRedisRateLimiter(redis),
				passwords: fastPasswords(),
				limits: { ...DEFAULT_LIMITS, registerMaxPerIp: 1000 },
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

	it("registers, signs in, reads me, signs out, and refuses the old cookie", async () => {
		const app = replica();
		const ada = { email: "Ada@Example.org", displayName: "Ada", password: "Correct-h0rse" };

		const registered = await request(app).post("/api/auth/register").send(ada).expect(201);
		expect(registered.headers["set-cookie"]).toBeUndefined();
		await request(app).post("/api/auth/register").send({ ...ada, email: "ada@example.ORG" }).expect(409);

		const login = await request(app)
			.post("/api/auth/login")
			.send({ email: "ADA@example.org", password: ada.password })
			.expect(200);
		const cookie = (login.headers["set-cookie"] as unknown as string[])[0].split(";")[0];
		const id = cookie.split("=")[1];
		expect(login.body.user).toEqual(registered.body.user);
		expect(await connections[0].exists(sessionKey(keyPrefix, id))).toBe(1);

		const me = await request(app).get("/api/auth/me").set("Cookie", cookie).expect(200);
		expect(me.body).toEqual({ user: registered.body.user });
		expect(me.text).not.toMatch(/argon2|passwordHash|password_hash/);

		await request(app)
			.post("/api/auth/logout")
			.set("Content-Type", "application/json")
			.set("Cookie", cookie)
			.expect(204);
		expect(await connections[0].exists(sessionKey(keyPrefix, id))).toBe(0);
		await request(app).get("/api/auth/me").set("Cookie", cookie).expect(401);
	});

	it("lets exactly one of several concurrent registrations of one email succeed", async () => {
		const apps = [replica(), replica()];
		const email = `race-${randomBytes(3).toString("hex")}@example.org`;

		const results = await Promise.all(
			Array.from({ length: 8 }, (_, i) =>
				request(apps[i % 2])
					.post("/api/auth/register")
					.send({ email: i % 3 ? email : email.toUpperCase(), displayName: `R${i}`, password: "Correct-h0rse" }),
			),
		);

		expect(results.map((res) => res.status).sort()).toEqual([201, 409, 409, 409, 409, 409, 409, 409]);
		const rows = await postgres.db.$client.query("select count(*)::int as n from users where lower(email) = $1", [
			email,
		]);
		expect(rows.rows[0].n).toBe(1);
	});

	it("holds the login rate limit across two replicas sharing Valkey", async () => {
		const [one, two] = [replica(), replica()];
		const email = `limit-${randomBytes(3).toString("hex")}@example.org`;
		await request(one).post("/api/auth/register").send({ email, displayName: "L", password: "Correct-h0rse" }).expect(201);

		for (let attempt = 0; attempt < 5; attempt++) {
			await request(attempt % 2 ? one : two)
				.post("/api/auth/login")
				.send({ email, password: "Wrong-h0rse" })
				.expect(401);
		}

		for (const app of [one, two]) {
			const res = await request(app).post("/api/auth/login").send({ email, password: "Correct-h0rse" });
			expect(res.status).toBe(429);
			expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
		}
	});
});
