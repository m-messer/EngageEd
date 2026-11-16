import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request, { type Response } from "supertest";
import type { Express } from "express";
import type { Redis } from "ioredis";
import { errorResponseSchema } from "@engageed/shared";
import { createApp } from "../../../src/app";
import type { RateLimitConfig } from "../../../src/config";
import { createAuthService } from "../../../src/services/auth";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createRedisRateLimiter } from "../../../src/services/rate-limit";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createRedisSessionStore } from "../../../src/services/sessions";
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

// Acceptance tests for F3 "Instructor sign-in" against real Postgres and
// Valkey: a throwaway database and a key prefix of this run's own. Skipped
// when the services do not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("instructor auth acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const PASSWORD = "Correct-h0rse!";
const unique = (label = "live") => `${label}-${randomBytes(4).toString("hex")}@example.org`;

function issuedCookies(res: Response): string[] {
	const header = res.headers["set-cookie"] as unknown;
	const all = Array.isArray(header) ? (header as string[]) : [];
	return all.filter((value) => !/=;|expires=thu, 01 jan 1970/i.test(value));
}

function sessionPair(res: Response): string {
	const issued = issuedCookies(res);
	expect(issued).toHaveLength(1);
	return issued[0].split(";")[0];
}

function expectJsonError(res: Response, status: number) {
	expect(res.status).toBe(status);
	expect(res.type).toBe("application/json");
	expect(errorResponseSchema.safeParse(res.body).success).toBe(true);
}

describe.skipIf(!reachable)("instructor auth acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance:${randomBytes(4).toString("hex")}:`;
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	const connections: Redis[] = [];

	/** One API replica: its own Valkey connection, the shared database and Valkey. */
	function replica(limits: Partial<RateLimitConfig> = {}): Express {
		const redis = createRequestRedisConnection(redisUrl, "acceptance");
		connections.push(redis);
		return createApp({
			health: async () => ({ healthy: true, body: { status: "ok", checks: { postgres: "ok", redis: "ok" } } }),
			auth: createAuthService({
				users: createUserStore(postgres.db),
				sessions: createRedisSessionStore(redis, { ttlSeconds: 60, keyPrefix }),
				limiter: createRedisRateLimiter(redis),
				passwords: fastPasswords(),
				limits: { ...DEFAULT_LIMITS, registerMaxPerIp: 1000, ...limits },
				keyPrefix,
			}),
			cookie: TEST_COOKIE,
			errors: { log: () => undefined },
		});
	}

	const register = (app: Express, body: object) => request(app).post("/api/auth/register").send(body);
	const login = (app: Express, body: object, cookie?: string) => {
		const req = request(app).post("/api/auth/login");
		if (cookie) req.set("Cookie", cookie);
		return req.send(body);
	};
	const me = (app: Express, cookie?: string) => {
		const req = request(app).get("/api/auth/me");
		return cookie ? req.set("Cookie", cookie) : req;
	};
	const logout = (app: Express, cookie?: string) => {
		const req = request(app).post("/api/auth/logout");
		if (cookie) req.set("Cookie", cookie);
		return req.send({});
	};
	const rowsFor = async (email: string) =>
		(
			await postgres.db.$client.query(
				"select id, email, display_name, password_hash, created_at from users where lower(email) = lower($1)",
				[email.trim()],
			)
		).rows;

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

	it("AC1/6/7: registers without signing in, logs in, reads /me, logs out on one replica and is refused on another", async () => {
		const [one, two] = [replica(), replica()];
		const email = unique("flow");

		const reg = await register(one, { email, displayName: "Grace", password: PASSWORD }).expect(201);
		expect(issuedCookies(reg)).toEqual([]);
		expect(reg.body).toEqual({ user: { id: expect.any(String), email, displayName: "Grace" } });

		const res = await login(two, { email, password: PASSWORD }).expect(200);
		const cookie = sessionPair(res);
		expect((await me(one, cookie).expect(200)).body).toEqual(reg.body);

		await logout(one, cookie).expect(204);
		expectJsonError(await me(two, cookie), 401);
		expectJsonError(await me(one, cookie), 401);
		await logout(two).expect(204);
	});

	it("AC2: refuses every case and whitespace variant of a registered email with 409, keeping one row", async () => {
		const app = replica();
		const email = unique("dup");
		await register(app, { email, displayName: "First", password: PASSWORD }).expect(201);

		for (const variant of [email.toUpperCase(), `  ${email}  `, ` ${email.toUpperCase()}\t`]) {
			expectJsonError(await register(app, { email: variant, displayName: "Second", password: PASSWORD }), 409);
		}

		const rows = await rowsFor(email);
		expect(rows).toHaveLength(1);
		expect(rows[0].display_name).toBe("First");
		expect(rows[0].email).toBe(email);
	});

	it("AC2: lets exactly one of a burst of duplicate registrations through, across replicas", async () => {
		const apps = [replica(), replica(), replica()];
		const email = unique("burst");
		const results = await Promise.all(
			Array.from({ length: 6 }, (_, i) =>
				register(apps[i % 3], { email: i % 2 ? ` ${email.toUpperCase()} ` : email, displayName: `B${i}`, password: PASSWORD }),
			),
		);
		expect(results.filter((r) => r.status === 201)).toHaveLength(1);
		for (const r of results.filter((r) => r.status !== 201)) {
			expectJsonError(r, 409);
		}
		expect(await rowsFor(email)).toHaveLength(1);
	});

	it("AC8: issues a fresh id per login and never adopts a planted one", async () => {
		const app = replica();
		const email = unique("fixation");
		await register(app, { email, displayName: "F", password: PASSWORD }).expect(201);
		const planted = `engageed_session=${randomBytes(32).toString("base64url")}`;

		const first = sessionPair(await login(app, { email, password: PASSWORD }, planted).expect(200));
		const second = sessionPair(await login(app, { email, password: PASSWORD }, first).expect(200));

		expect(first).not.toBe(planted);
		expect(second).not.toBe(first);
		expectJsonError(await me(app, planted), 401);
		await me(app, second).expect(200);
	});

	it("AC9: 429 with Retry-After after repeated failures, correct password refused, other account unaffected, open again after the window", async () => {
		const app = replica({ loginWindowSeconds: 2 });
		const [victim, other] = [unique("locked"), unique("bystander")];
		await register(app, { email: victim, displayName: "V", password: PASSWORD }).expect(201);
		await register(app, { email: other, displayName: "O", password: PASSWORD }).expect(201);

		let limited: Response | undefined;
		for (let i = 0; i < 50 && !limited; i++) {
			const res = await login(app, { email: victim, password: "Wrong-h0rse!" });
			if (res.status === 429) limited = res;
			else expectJsonError(res, 401);
		}
		expect(limited, "never refused with 429").toBeDefined();
		expectJsonError(limited as Response, 429);
		expect(Number((limited as Response).headers["retry-after"])).toBeGreaterThan(0);

		const correct = await login(app, { email: victim, password: PASSWORD });
		expectJsonError(correct, 429);
		expect(Number(correct.headers["retry-after"])).toBeGreaterThan(0);
		expect(issuedCookies(correct)).toEqual([]);

		await login(app, { email: other, password: PASSWORD }).expect(200);

		await new Promise((resolve) => setTimeout(resolve, 2600));
		await login(app, { email: victim, password: PASSWORD }).expect(200);
	}, 20_000);

	it("AC11/12: extra fields cannot set id, password hash or created_at, and no hash is returned", async () => {
		const app = replica();
		const email = unique("extras");
		const chosenId = "11111111-1111-4111-8111-111111111111";
		const chosenHash = "$argon2id$v=19$m=1024,t=1,p=1$AAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

		const res = await register(app, {
			email,
			displayName: "X",
			password: PASSWORD,
			id: chosenId,
			passwordHash: chosenHash,
			password_hash: chosenHash,
			createdAt: "2000-01-01T00:00:00Z",
			created_at: "2000-01-01T00:00:00Z",
		});

		expect([201, 400]).toContain(res.status);
		const rows = await rowsFor(email);
		if (res.status === 400) {
			expect(rows).toHaveLength(0);
			return;
		}
		expect(rows).toHaveLength(1);
		expect(rows[0].id).not.toBe(chosenId);
		expect(rows[0].password_hash).not.toBe(chosenHash);
		expect(rows[0].password_hash).toMatch(/^\$argon2id\$/);
		expect(new Date(rows[0].created_at).getFullYear()).toBeGreaterThan(2000);
		for (const text of [res.text, JSON.stringify(res.headers)]) {
			expect(text).not.toContain(rows[0].password_hash);
			expect(text).not.toContain(PASSWORD);
		}
		const signed = await login(app, { email, password: PASSWORD }).expect(200);
		expect(signed.text).not.toContain(rows[0].password_hash);
		expect(signed.text).not.toMatch(/argon2|password/i);
	});
});
