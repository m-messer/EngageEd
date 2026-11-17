import { describe, expect, it, vi } from "vitest";
import request, { type Response } from "supertest";
import type { Express } from "express";
import { authUserResponseSchema, errorResponseSchema } from "@engageed/shared";
import { createApp } from "../../../src/app";
import { SECURE_SESSION_COOKIE_NAME, SESSION_COOKIE_NAME } from "../../../src/middleware/auth";
import { createAuthService } from "../../../src/services/auth";
import { createRedisRateLimiter } from "../../../src/services/rate-limit";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createRedisSessionStore } from "../../../src/services/sessions";
import { createPostgres } from "../../../src/services/postgres";
import { createUserStore } from "../../../src/services/users";
import {
	createMemorySessionStore,
	createMemoryUserStore,
	createTestApp,
	DEFAULT_LIMITS,
	fastPasswords,
	TEST_COOKIE,
} from "../../support/auth";
import { closedPort, silentServer } from "../../support/services";

const ADA = { email: "Ada@Example.org", displayName: "Ada Lovelace", password: "Correct-h0rse" };

const register = (app: Express, body: object = ADA) => request(app).post("/api/auth/register").send(body);
const login = (app: Express, body: object = { email: ADA.email, password: ADA.password }) =>
	request(app).post("/api/auth/login").send(body);
const logout = (app: Express, cookie?: string) => {
	const req = request(app).post("/api/auth/logout").set("Content-Type", "application/json");
	return cookie ? req.set("Cookie", cookie) : req;
};
const me = (app: Express, cookie?: string) => {
	const req = request(app).get("/api/auth/me");
	return cookie ? req.set("Cookie", cookie) : req;
};

function setCookies(res: Response): string[] {
	const header = res.headers["set-cookie"] as unknown;
	return Array.isArray(header) ? header : [];
}

/** The `name=value` pair of the session cookie the response set. */
function sessionCookie(res: Response, name = SESSION_COOKIE_NAME): string {
	const cookie = setCookies(res).find((value) => value.startsWith(`${name}=`));
	if (!cookie) {
		throw new Error(`no ${name} cookie in ${JSON.stringify(setCookies(res))}`);
	}
	return cookie.split(";")[0];
}

async function signedIn(app: Express): Promise<string> {
	await register(app).expect(201);
	return sessionCookie(await login(app).expect(200));
}

function expectNoHash(res: Response): void {
	expect(res.text).not.toMatch(/passwordHash|password_hash|\$argon2/);
}

describe("POST /api/auth/register", () => {
	it("creates the account and answers 201 with the user, without signing in", async () => {
		const { app, users } = createTestApp();

		const res = await register(app);

		expect(res.status).toBe(201);
		expect(authUserResponseSchema.parse(res.body)).toEqual({
			user: { id: expect.any(String), email: "ada@example.org", displayName: "Ada Lovelace" },
		});
		expect(Object.keys(res.body.user).sort()).toEqual(["displayName", "email", "id"]);
		expect(setCookies(res)).toEqual([]);
		expectNoHash(res);
		expect(users.all()).toHaveLength(1);
		expect(users.all()[0].passwordHash).toMatch(/^\$argon2id\$/);
		expect(users.all()[0].passwordHash).not.toContain(ADA.password);
	});

	it("answers 400 with the first validation message", async () => {
		const { app } = createTestApp();

		const res = await register(app, { ...ADA, password: "short" });

		expect(res.status).toBe(400);
		expect(res.body).toEqual({ error: expect.stringMatching(/^Your password must be between 8 and 128/) });
		expect(errorResponseSchema.safeParse(res.body).success).toBe(true);
	});

	it("answers 400 for a body that is not an object", async () => {
		const { app } = createTestApp();

		const res = await request(app)
			.post("/api/auth/register")
			.set("Content-Type", "application/json")
			.send("[1, 2]");

		expect(res.status).toBe(400);
		expect(res.body).toEqual({ error: "The request body must be a JSON object." });
	});

	it("answers 409 for an email that is already registered, in any case", async () => {
		const { app, users } = createTestApp();
		await register(app).expect(201);

		for (const email of [ADA.email, "ada@example.ORG", "  ADA@EXAMPLE.ORG  "]) {
			const res = await register(app, { ...ADA, email });
			expect(res.status, email).toBe(409);
			expect(res.body).toEqual({ error: "This email is already in use." });
		}
		expect(users.all()).toHaveLength(1);
	});

	it("rate-limits registrations per client IP", async () => {
		const { app } = createTestApp({ limits: { registerMaxPerIp: 2, registerWindowSeconds: 60 } });
		await register(app, { ...ADA, email: "a@example.org" }).expect(201);
		await register(app, { ...ADA, email: "b@example.org" }).expect(201);

		const res = await register(app, { ...ADA, email: "c@example.org" });

		expect(res.status).toBe(429);
		expect(res.body).toEqual({ error: "Too many attempts. Try again in 1 minute." });
		expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
		expect(Number(res.headers["retry-after"])).toBeLessThanOrEqual(60);
	});
});

describe("POST /api/auth/login", () => {
	it("answers 200 with the user and sets the session cookie", async () => {
		const { app, sessions } = createTestApp();
		await register(app).expect(201);

		const res = await login(app);

		expect(res.status).toBe(200);
		expect(authUserResponseSchema.parse(res.body).user).toMatchObject({
			email: "ada@example.org",
			displayName: "Ada Lovelace",
		});
		expectNoHash(res);
		const [cookie] = setCookies(res);
		const [pair, ...attributes] = cookie.split(";").map((part) => part.trim());
		expect(pair).toMatch(/^engageed_session=[A-Za-z0-9_-]{43}$/);
		expect(attributes).toEqual(
			expect.arrayContaining(["Max-Age=604800", "Path=/", "HttpOnly", "SameSite=Lax"]),
		);
		expect(attributes).not.toContain("Secure");
		expect(attributes.some((attribute) => attribute.startsWith("Domain"))).toBe(false);
		expect(sessions.ids()).toEqual([pair.split("=")[1]]);
	});

	it("marks the cookie Secure, with the __Host- prefix, when COOKIE_SECURE is on", async () => {
		const { app } = createTestApp({ cookie: { secure: true, maxAgeSeconds: 60 } });
		await register(app).expect(201);

		const res = await login(app).expect(200);

		const [cookie] = setCookies(res);
		expect(cookie.startsWith(`${SECURE_SESSION_COOKIE_NAME}=`)).toBe(true);
		expect(cookie).toContain("Secure");
		expect(cookie).toContain("Path=/");
		expect(cookie).toContain("Max-Age=60");
	});

	it("matches the email case-insensitively", async () => {
		const { app } = createTestApp();
		await register(app, { ...ADA, email: "A@x.org" }).expect(201);

		await login(app, { email: "a@X.org", password: ADA.password }).expect(200);
		await register(app, { ...ADA, email: "a@X.org" }).expect(409);
	});

	it("answers an unknown email and a wrong password identically", async () => {
		const { app } = createTestApp();
		await register(app).expect(201);

		const unknown = await login(app, { email: "nobody@example.org", password: ADA.password });
		const wrong = await login(app, { email: ADA.email, password: "Wrong-h0rse" });

		for (const res of [unknown, wrong]) {
			expect(res.status).toBe(401);
			expect(res.body).toEqual({ error: "Incorrect email or password." });
			expect(setCookies(res)).toEqual([]);
		}
		expect(unknown.text).toBe(wrong.text);
		const headers = (res: Response) => {
			const { date: _date, ...rest } = res.headers;
			return rest;
		};
		expect(headers(unknown)).toEqual(headers(wrong));
	});

	it("verifies a password even when the email is unknown", async () => {
		const passwords = fastPasswords();
		const verify = vi.spyOn(passwords, "verify");
		const { app } = createTestApp({ passwords });

		await login(app, { email: "nobody@example.org", password: "anything" }).expect(401);

		expect(verify).toHaveBeenCalledWith(undefined, "anything");
	});

	it("answers 400 when the password is missing", async () => {
		const { app } = createTestApp();

		const res = await login(app, { email: ADA.email });

		expect(res.status).toBe(400);
		expect(res.body).toEqual({ error: "You must enter your password." });
	});

	it("issues a new session id on every sign-in and ends the one the client held", async () => {
		const { app, sessions } = createTestApp();
		await register(app).expect(201);

		const first = sessionCookie(await login(app).expect(200));
		const second = sessionCookie(await login(app).set("Cookie", first).expect(200));
		const third = sessionCookie(await login(app).expect(200));

		expect(new Set([first, second, third]).size).toBe(3);
		await me(app, first).expect(401);
		await me(app, second).expect(200);
		await me(app, third).expect(200);
		expect(sessions.ids()).toHaveLength(2);
	});

	describe("rate limit", () => {
		it("answers 429 with Retry-After after too many failures and does not check the password", async () => {
			const passwords = fastPasswords();
			const { app } = createTestApp({ passwords });
			await register(app).expect(201);
			const verify = vi.spyOn(passwords, "verify");

			for (let attempt = 1; attempt <= 5; attempt++) {
				await login(app, { email: ADA.email, password: "Wrong-h0rse" }).expect(401);
			}
			const blocked = await login(app);

			expect(blocked.status).toBe(429);
			expect(blocked.body).toEqual({ error: "Too many attempts. Try again in 15 minutes." });
			const retryAfter = Number(blocked.headers["retry-after"]);
			expect(retryAfter).toBeGreaterThan(890);
			expect(retryAfter).toBeLessThanOrEqual(900);
			expect(setCookies(blocked)).toEqual([]);
			expect(verify).toHaveBeenCalledTimes(5);
		});

		it("counts per email and IP, so another account from the same IP still works", async () => {
			const { app } = createTestApp();
			await register(app).expect(201);
			await register(app, { ...ADA, email: "grace@example.org" }).expect(201);

			for (let attempt = 1; attempt <= 5; attempt++) {
				await login(app, { email: ADA.email, password: "Wrong-h0rse" }).expect(401);
			}

			await login(app, { email: ADA.email, password: ADA.password }).expect(429);
			await login(app, { email: "grace@example.org", password: ADA.password }).expect(200);
		});

		it("counts unknown emails the same as real ones", async () => {
			const { app } = createTestApp();

			for (let attempt = 1; attempt <= 5; attempt++) {
				await login(app, { email: "nobody@example.org", password: "x" }).expect(401);
			}

			await login(app, { email: "nobody@example.org", password: "x" }).expect(429);
		});

		it("limits failures per IP across emails, more loosely", async () => {
			const { app } = createTestApp({ limits: { loginMaxFailures: 5, loginMaxFailuresPerIp: 8 } });
			await register(app).expect(201);

			for (let attempt = 1; attempt <= 8; attempt++) {
				await login(app, { email: `guess${attempt}@example.org`, password: "x" }).expect(401);
			}

			const res = await login(app);
			expect(res.status).toBe(429);
			expect(res.headers["retry-after"]).toBeDefined();
		});

		it("clears the email and IP counter on a successful sign-in", async () => {
			const { app } = createTestApp();
			await register(app).expect(201);

			for (let attempt = 1; attempt <= 4; attempt++) {
				await login(app, { email: ADA.email, password: "Wrong-h0rse" }).expect(401);
			}
			await login(app).expect(200);
			for (let attempt = 1; attempt <= 5; attempt++) {
				await login(app, { email: ADA.email, password: "Wrong-h0rse" }).expect(401);
			}

			await login(app).expect(429);
		});

		it("ignores X-Forwarded-For unless a proxy is trusted", async () => {
			const { app } = createTestApp({ limits: { loginMaxFailures: 2 } });

			for (const forwarded of ["203.0.113.1", "203.0.113.2"]) {
				await login(app, { email: ADA.email, password: "x" }).set("X-Forwarded-For", forwarded).expect(401);
			}

			await login(app, { email: ADA.email, password: "x" }).set("X-Forwarded-For", "203.0.113.3").expect(429);
		});

		it("counts per forwarded client address behind a trusted proxy", async () => {
			const { app } = createTestApp({ limits: { loginMaxFailures: 2 }, trustProxy: 1 });
			const attempt = (forwarded: string) =>
				login(app, { email: ADA.email, password: "x" }).set("X-Forwarded-For", forwarded);

			await attempt("203.0.113.1").expect(401);
			await attempt("203.0.113.1").expect(401);
			await attempt("203.0.113.1").expect(429);
			// A client cannot pick its address: the proxy appends the real one last.
			await attempt("203.0.113.2, 203.0.113.1").expect(429);
			await attempt("203.0.113.2").expect(401);
		});

		it("behind two proxies (TRUST_PROXY=2) counts against the client the outer proxy saw", async () => {
			const { app, limiter } = createTestApp({ limits: { loginMaxFailures: 2 }, trustProxy: 2 });
			// What the API receives behind a TLS proxy and the web container:
			// "<client>, <TLS proxy>", with the web container as the socket peer.
			const attempt = (forwarded: string) =>
				login(app, { email: ADA.email, password: "x" }).set("X-Forwarded-For", forwarded);

			await attempt("203.0.113.1, 10.0.0.2").expect(401);
			await attempt("203.0.113.1, 10.0.0.2").expect(401);
			await attempt("203.0.113.1, 10.0.0.2").expect(429);
			// Another client behind the same TLS proxy has its own count.
			await attempt("203.0.113.2, 10.0.0.2").expect(401);
			// A value the client prepended itself is not the one counted.
			await attempt("198.51.100.66, 203.0.113.1, 10.0.0.2").expect(429);
			expect(limiter.keys()).toContain("engageed:ratelimit:login:ip:203.0.113.1");
			expect(limiter.keys()).not.toContain("engageed:ratelimit:login:ip:10.0.0.2");
		});

		it("with only one trusted hop, the same traffic all counts against the TLS proxy", async () => {
			const { app, limiter } = createTestApp({ limits: { loginMaxFailures: 2 }, trustProxy: 1 });
			const attempt = (forwarded: string) =>
				login(app, { email: ADA.email, password: "x" }).set("X-Forwarded-For", forwarded);

			await attempt("203.0.113.1, 10.0.0.2").expect(401);
			await attempt("203.0.113.2, 10.0.0.2").expect(401);
			// Every client looks like the proxy, and client-prepended values are ignored.
			await attempt("198.51.100.66, 203.0.113.3, 10.0.0.2").expect(429);
			expect(limiter.keys().filter((key) => key.includes(":login:ip:"))).toEqual([
				"engageed:ratelimit:login:ip:10.0.0.2",
			]);
		});

		it("puts forwarded values that are not IP addresses in one bucket, so rotating junk does not help", async () => {
			const { app, limiter } = createTestApp({ limits: { loginMaxFailures: 3 }, trustProxy: 1 });
			const junk = ["10.9.20737.3", "x".repeat(3000), "not-an-ip", "1.2.3"];

			for (const forwarded of junk.slice(0, 3)) {
				await login(app, { email: ADA.email, password: "x" }).set("X-Forwarded-For", forwarded).expect(401);
			}
			await login(app, { email: ADA.email, password: "x" }).set("X-Forwarded-For", junk[3]).expect(429);
			for (const key of limiter.keys()) {
				expect(key.length).toBeLessThan(120);
			}
			expect(limiter.keys()).toContain("engageed:ratelimit:login:ip:invalid");
		});
	});
});

describe("session lifetime", () => {
	const DAY = 24 * 3600;

	it("never sets a cookie Max-Age past the session's absolute cap, and signs out once it passes", async () => {
		let now = Date.parse("2026-11-01T09:00:00Z");
		const sessions = createMemorySessionStore(() => now, { ttlSeconds: 7 * DAY, maxAgeSeconds: 30 * DAY });
		const { app } = createTestApp({ sessions, cookie: { secure: false, maxAgeSeconds: 7 * DAY } });
		const cookie = await signedIn(app);
		const started = now;

		// In use every six days, so the idle lifetime never runs out.
		let res;
		for (const day of [6, 12, 18, 23]) {
			now = started + day * DAY * 1000;
			res = await me(app, cookie).expect(200);
			expect(setCookies(res)[0]).toContain(`Max-Age=${7 * DAY}`);
		}

		now = started + 28 * DAY * 1000;
		res = await me(app, cookie).expect(200);
		expect(setCookies(res)[0]).toContain(`Max-Age=${2 * DAY}`);

		now = started + 30 * DAY * 1000;
		res = await me(app, cookie);
		expect(res.status).toBe(401);
		expect(setCookies(res)[0]).toMatch(/^engageed_session=;/);
		expect(sessions.ids()).toEqual([]);
	});

	it("gives the login cookie the shorter of the idle lifetime and the cap", async () => {
		const sessions = createMemorySessionStore(Date.now, { ttlSeconds: 7 * DAY, maxAgeSeconds: 3600 });
		const { app } = createTestApp({ sessions, cookie: { secure: false, maxAgeSeconds: 7 * DAY } });
		await register(app).expect(201);

		const res = await login(app).expect(200);

		expect(setCookies(res)[0]).toContain("Max-Age=3600");
	});
});

describe("when Postgres is unreachable", () => {
	it("answers 503, not 500, quickly", async () => {
		const postgres = createPostgres(`postgres://u:p@127.0.0.1:${await closedPort()}/db`);
		const log = vi.fn();
		try {
			const { app } = createTestApp({ users: createUserStore(postgres.db), errors: { log } });

			for (const send of [() => register(app), () => login(app)]) {
				const started = Date.now();
				const res = await send();
				expect(res.status).toBe(503);
				expect(res.body).toEqual({ error: "Service temporarily unavailable. Try again shortly." });
				expect(Date.now() - started).toBeLessThan(2500);
			}
			expect(log).toHaveBeenCalledTimes(1);
			expect(log.mock.calls[0][0]).toMatch(/^postgres unavailable/);
		} finally {
			await postgres.close();
		}
	});
});

describe("POST /api/auth/logout", () => {
	it("answers 204, ends the session and clears the cookie", async () => {
		const { app, sessions } = createTestApp();
		const cookie = await signedIn(app);

		const res = await logout(app, cookie);

		expect(res.status).toBe(204);
		expect(res.text).toBe("");
		const [cleared] = setCookies(res);
		expect(cleared).toMatch(/^engageed_session=;/);
		expect(cleared).toContain("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
		expect(cleared).toContain("HttpOnly");
		expect(cleared).toContain("Path=/");
		expect(sessions.ids()).toEqual([]);
	});

	it("makes a replayed cookie answer 401", async () => {
		const { app } = createTestApp();
		const cookie = await signedIn(app);
		await logout(app, cookie).expect(204);

		const res = await me(app, cookie);

		expect(res.status).toBe(401);
		expect(res.body).toEqual({ error: "Not signed in." });
	});

	it("answers 204 without a session", async () => {
		const { app } = createTestApp();

		await logout(app).expect(204);
		await logout(app, "engageed_session=not-a-session-id").expect(204);
	});
});

describe("GET /api/auth/me", () => {
	it("answers 200 with the signed-in user and renews the cookie", async () => {
		const { app } = createTestApp();
		const cookie = await signedIn(app);

		const res = await me(app, cookie);

		expect(res.status).toBe(200);
		expect(authUserResponseSchema.parse(res.body).user).toMatchObject({ email: "ada@example.org" });
		expect(Object.keys(res.body.user).sort()).toEqual(["displayName", "email", "id"]);
		expectNoHash(res);
		expect(res.headers["cache-control"]).toBe("no-store");
		expect(sessionCookie(res)).toBe(cookie);
		expect(setCookies(res)[0]).toContain("Max-Age=604800");
	});

	it("answers 401 without a cookie", async () => {
		const { app } = createTestApp();

		const res = await me(app);

		expect(res.status).toBe(401);
		expect(res.body).toEqual({ error: "Not signed in." });
		expect(errorResponseSchema.safeParse(res.body).success).toBe(true);
	});

	it("answers 401 and clears the cookie for an unknown or malformed session id", async () => {
		const { app } = createTestApp();

		for (const cookie of [`engageed_session=${"A".repeat(43)}`, "engageed_session=../../etc"]) {
			const res = await me(app, cookie);
			expect(res.status).toBe(401);
			expect(setCookies(res)[0]).toMatch(/^engageed_session=;/);
		}
	});

	it("answers 401 and ends the session when the user no longer exists", async () => {
		const { app, users, sessions } = createTestApp();
		const cookie = await signedIn(app);
		users.delete(users.all()[0].id);

		await me(app, cookie).expect(401);

		expect(sessions.ids()).toEqual([]);
	});
});

describe("CSRF defences", () => {
	it.each(["/api/auth/register", "/api/auth/login", "/api/auth/logout"])(
		"refuses a form-encoded post to %s with 415",
		async (path) => {
			const { app, users } = createTestApp();

			const res = await request(app)
				.post(path)
				.type("form")
				.send({ email: ADA.email, displayName: ADA.displayName, password: ADA.password });

			expect(res.status).toBe(415);
			expect(res.body).toEqual({ error: "Requests must be sent as application/json." });
			expect(users.all()).toEqual([]);
		},
	);

	it("refuses text/plain, which a form can also send, and a post with no Content-Type", async () => {
		const { app } = createTestApp();
		const cookie = await signedIn(app);

		await request(app).post("/api/auth/login").set("Content-Type", "text/plain").send(JSON.stringify(ADA)).expect(415);
		await request(app).post("/api/auth/logout").set("Cookie", cookie).expect(415);
		await me(app, cookie).expect(200);
	});

	it("accepts application/json with a charset", async () => {
		const { app } = createTestApp();
		await register(app).expect(201);

		await request(app)
			.post("/api/auth/login")
			.set("Content-Type", "application/json; charset=utf-8")
			.send(JSON.stringify({ email: ADA.email, password: ADA.password }))
			.expect(200);
	});

	it("sends no CORS headers", async () => {
		const { app } = createTestApp();

		const res = await request(app)
			.options("/api/auth/login")
			.set("Origin", "https://evil.example")
			.set("Access-Control-Request-Method", "POST");

		expect(res.headers["access-control-allow-origin"]).toBeUndefined();
		expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
	});
});

describe("when Valkey is unreachable", () => {
	async function appOnRedis(redisUrl: string) {
		const redis = createRequestRedisConnection(redisUrl, "test");
		redis.on("error", () => undefined);
		const users = createMemoryUserStore();
		const log = vi.fn();
		const app = createApp({
			health: async () => ({ healthy: true, body: { status: "ok", checks: { postgres: "ok", redis: "ok" } } }),
			auth: createAuthService({
				users,
				sessions: createRedisSessionStore(redis, { ttlSeconds: 60, keyPrefix: "engageed:test:" }),
				limiter: createRedisRateLimiter(redis),
				passwords: fastPasswords(),
				limits: DEFAULT_LIMITS,
			}),
			cookie: TEST_COOKIE,
			errors: { log },
		});
		return { app, users, log, close: () => redis.disconnect() };
	}

	async function expect503(res: Response, started: number) {
		expect(res.status).toBe(503);
		expect(res.type).toBe("application/json");
		expect(res.body).toEqual({ error: "Service temporarily unavailable. Try again shortly." });
		expect(Date.now() - started).toBeLessThan(2500);
	}

	it.each([
		["refused", async () => ({ url: `redis://127.0.0.1:${await closedPort()}`, close: async () => undefined })],
		[
			"silent",
			async () => {
				const silent = await silentServer();
				return { url: `redis://127.0.0.1:${silent.port}`, close: silent.close };
			},
		],
	])("answers 503 quickly, failing closed, when the connection is %s", async (_case, server) => {
		const { url, close: closeServer } = await server();
		const { app, users, log, close } = await appOnRedis(url);
		try {
			let started = Date.now();
			await expect503(await register(app), started);
			// Fail closed: the limiter could not count, so nothing was created or checked.
			expect(users.all()).toEqual([]);

			started = Date.now();
			await expect503(await login(app), started);

			started = Date.now();
			await expect503(await me(app, `engageed_session=${"A".repeat(43)}`), started);

			started = Date.now();
			await expect503(await logout(app, `engageed_session=${"A".repeat(43)}`), started);

			expect(log).toHaveBeenCalled();
		} finally {
			close();
			await closeServer();
		}
	});
});
