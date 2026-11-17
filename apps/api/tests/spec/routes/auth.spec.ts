import { describe, expect, it, vi } from "vitest";
import request, { type Response } from "supertest";
import type { Express } from "express";
import { authUserResponseSchema, errorResponseSchema } from "@engageed/shared";
import { createApp } from "../../../src/app";
import { SECURE_SESSION_COOKIE_NAME, SESSION_COOKIE_NAME } from "../../../src/middleware/auth";
import { FLOW_COOKIE_NAME, SECURE_FLOW_COOKIE_NAME } from "../../../src/routes/auth";
import { createAuthService } from "../../../src/services/auth";
import { createRedisRateLimiter } from "../../../src/services/rate-limit";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createRedisSessionStore } from "../../../src/services/sessions";
import { createRedisSignInFlowStore } from "../../../src/services/sign-in-flows";
import { createPostgres } from "../../../src/services/postgres";
import { createUserStore } from "../../../src/services/users";
import {
	ADA,
	BOB,
	callback,
	createFakeOidc,
	createMemorySessionStore,
	createMemoryUserStore,
	createTestApp,
	DEFAULT_LIMITS,
	issuedCookie,
	setCookies,
	signIn,
	startSignIn,
	TEST_AUTHORIZATION_ENDPOINT,
	TEST_COOKIE,
} from "../../support/auth";
import { closedPort, silentServer } from "../../support/services";

const logout = (app: Express, cookie?: string) => {
	const req = request(app).post("/api/auth/logout").set("Content-Type", "application/json");
	return cookie ? req.set("Cookie", cookie) : req;
};
const me = (app: Express, cookie?: string) => {
	const req = request(app).get("/api/auth/me");
	return cookie ? req.set("Cookie", cookie) : req;
};

function attributes(header: string): string[] {
	return header
		.split(";")
		.slice(1)
		.map((part) => part.trim());
}

/** A failed sign-in: a redirect to the error page with `code`, no session and no body to parse. */
function expectSignInError(res: Response, code: string) {
	expect(res.status).toBe(302);
	expect(res.headers.location).toBe(`/?signInError=${code}`);
	expect(res.type).not.toBe("application/json");
	expect(issuedCookie(res, SESSION_COOKIE_NAME)).toBeUndefined();
	expect(issuedCookie(res, SECURE_SESSION_COOKIE_NAME)).toBeUndefined();
}

describe("GET /api/auth/login", () => {
	it("redirects to the provider and sets a short-lived HttpOnly, SameSite=Lax flow cookie", async () => {
		const { app, flows } = createTestApp();

		const { res, state, flowCookie } = await startSignIn(app, "/EducatorHome/sessions");

		expect(res.status).toBe(302);
		expect(res.headers.location?.startsWith(`${TEST_AUTHORIZATION_ENDPOINT}?`)).toBe(true);
		expect(state).toBeDefined();
		expect(res.headers["cache-control"]).toBe("no-store");
		expect(flowCookie).toMatch(new RegExp(`^${FLOW_COOKIE_NAME}=[\\w-]{43}$`));
		const header = setCookies(res).find((value) => value.startsWith(`${FLOW_COOKIE_NAME}=`)) ?? "";
		expect(attributes(header)).toEqual(expect.arrayContaining(["Max-Age=600", "Path=/", "HttpOnly", "SameSite=Lax"]));
		expect(attributes(header)).not.toContain("Secure");
		expect(issuedCookie(res, SESSION_COOKIE_NAME)).toBeUndefined();
		expect(flows.size()).toBe(1);
	});

	it("uses a Secure __Host- flow cookie when COOKIE_SECURE is on", async () => {
		const { app } = createTestApp({ cookie: { secure: true, maxAgeSeconds: 604_800 } });

		const { res, flowCookie } = await startSignIn(app, undefined, SECURE_FLOW_COOKIE_NAME);

		expect(flowCookie).toBeDefined();
		const header = setCookies(res).find((value) => value.startsWith(`${SECURE_FLOW_COOKIE_NAME}=`)) ?? "";
		expect(attributes(header)).toEqual(expect.arrayContaining(["Secure", "Path=/", "HttpOnly"]));
	});

	it("redirects to the error page, storing nothing, when the provider is unreachable", async () => {
		const log = vi.fn();
		const { app, flows, oidc } = createTestApp({ errors: { log } });
		oidc.outage = true;

		const { res, flowCookie } = await startSignIn(app);

		expectSignInError(res, "unavailable");
		expect(flowCookie).toBeUndefined();
		expect(flows.size()).toBe(0);
		expect(log).toHaveBeenCalledTimes(1);
		expect(log.mock.calls[0][0]).toMatch(
			/^idp unavailable, sign-in failed \(unavailable\) \(logged at most once a minute\): Error: connect ECONNREFUSED$/,
		);
	});

	it("logs an outage once a minute, as one summary line, however many sign-ins it fails", async () => {
		let now = 1_000_000;
		const log = vi.fn();
		const { app, oidc } = createTestApp({ errors: { log, now: () => now } });
		oidc.outage = true;

		for (let attempt = 0; attempt < 5; attempt++) {
			expectSignInError((await startSignIn(app)).res, "unavailable");
		}
		const { state, flowCookie } = await (async () => {
			oidc.outage = false;
			const started = await startSignIn(app);
			oidc.outage = true;
			return started;
		})();
		expectSignInError(await callback(app, { code: "c", state: state ?? "" }, [flowCookie]), "unavailable");
		expect(log).toHaveBeenCalledTimes(1);
		expect(log.mock.calls[0][0]).not.toContain("\n");

		now += 60_000;
		await startSignIn(app);
		expect(log).toHaveBeenCalledTimes(2);
	});

	describe("rate limit", () => {
		/** Whether this GET /login went to the provider (true) or was rate limited (false). */
		const started = (res: Response) => String(res.headers.location).startsWith(TEST_AUTHORIZATION_ENDPOINT);

		it("redirects to /?signInError=rate_limited with Retry-After past the per-IP limit, and starts nothing", async () => {
			const { app, flows } = createTestApp({ limits: { signInMaxPerIp: 2, signInWindowSeconds: 120 } });
			await startSignIn(app);
			await startSignIn(app);

			const { res } = await startSignIn(app);

			expectSignInError(res, "rate_limited");
			expect(res.headers["retry-after"]).toBe("120");
			expect(issuedCookie(res, FLOW_COOKIE_NAME)).toBeUndefined();
			expect(flows.size()).toBe(2);
		});

		it("ignores X-Forwarded-For unless a proxy is trusted", async () => {
			const { app } = createTestApp({ limits: { signInMaxPerIp: 2 } });
			const start = (forwarded: string) => request(app).get("/api/auth/login").set("X-Forwarded-For", forwarded);

			expect(started(await start("203.0.113.1"))).toBe(true);
			expect(started(await start("203.0.113.2"))).toBe(true);
			expect(started(await start("203.0.113.3"))).toBe(false);
		});

		it("counts per forwarded client address behind a trusted proxy", async () => {
			const { app, limiter } = createTestApp({ limits: { signInMaxPerIp: 1 }, trustProxy: 1 });
			const start = (forwarded: string) => request(app).get("/api/auth/login").set("X-Forwarded-For", forwarded);

			expect(started(await start("203.0.113.1"))).toBe(true);
			expect(started(await start("203.0.113.1"))).toBe(false);
			// A client cannot pick its address: the proxy appends the real one last.
			expect(started(await start("203.0.113.2, 203.0.113.1"))).toBe(false);
			expect(started(await start("203.0.113.2"))).toBe(true);
			expect(limiter.keys()).toContain("engageed:ratelimit:signin:ip:203.0.113.1");
		});

		it("puts forwarded values that are not IP addresses in one bucket", async () => {
			const { app, limiter } = createTestApp({ limits: { signInMaxPerIp: 2 }, trustProxy: 1 });
			const start = (forwarded: string) => request(app).get("/api/auth/login").set("X-Forwarded-For", forwarded);

			expect(started(await start("not-an-ip"))).toBe(true);
			expect(started(await start("x".repeat(3000)))).toBe(true);
			expect(started(await start("1.2.3"))).toBe(false);
			expect(limiter.keys()).toEqual(["engageed:ratelimit:signin:ip:invalid"]);
		});
	});
});

describe("GET /api/auth/callback", () => {
	it("signs the instructor in, clears the flow cookie and redirects to the return path", async () => {
		const { app, oidc, sessions } = createTestApp();

		const { res, cookie, id } = await signIn(app, oidc, ADA, { returnTo: "/EducatorHome/collections?tab=2" });

		expect(res.status).toBe(302);
		expect(res.headers.location).toBe("/EducatorHome/collections?tab=2");
		expect(res.headers["cache-control"]).toBe("no-store");
		const header = setCookies(res).find((value) => value.startsWith(`${SESSION_COOKIE_NAME}=`)) ?? "";
		expect(attributes(header)).toEqual(expect.arrayContaining(["Max-Age=604800", "Path=/", "HttpOnly", "SameSite=Lax"]));
		expect(attributes(header)).not.toContain("Secure");
		const cleared = setCookies(res).find((value) => value.startsWith(`${FLOW_COOKIE_NAME}=;`));
		expect(cleared).toContain("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
		expect(sessions.ids()).toEqual([cookie.split("=")[1]]);
		const body = await me(app, cookie).expect(200);
		expect(body.body).toEqual({ user: { id, email: "ada@example.org", displayName: "Ada Lovelace" } });
	});

	it("uses Secure __Host- cookies when COOKIE_SECURE is on", async () => {
		const { app, oidc } = createTestApp({ cookie: { secure: true, maxAgeSeconds: 604_800 } });

		const { res, cookie } = await signIn(app, oidc, ADA, {
			sessionCookieName: SECURE_SESSION_COOKIE_NAME,
			flowCookieName: SECURE_FLOW_COOKIE_NAME,
		});

		const header = setCookies(res).find((value) => value.startsWith(`${SECURE_SESSION_COOKIE_NAME}=`)) ?? "";
		expect(attributes(header)).toContain("Secure");
		await me(app, cookie).expect(200);
	});

	it("lands on the default page when no return path was given", async () => {
		const { app, oidc } = createTestApp();

		const { res } = await signIn(app, oidc);

		expect(res.headers.location).toBe("/EducatorHome");
	});

	it.each(["//evil.example/", "https://evil.example/", "/\\evil.example", "javascript:alert(1)", "/%0d%0aSet-Cookie:x=1"])(
		"never redirects off the site for returnTo=%s",
		async (returnTo) => {
			const { app, oidc } = createTestApp();

			const { res } = await signIn(app, oidc, ADA, { returnTo });

			const location = String(res.headers.location);
			expect(location.startsWith("/")).toBe(true);
			expect(location.startsWith("//")).toBe(false);
			expect(location).not.toMatch(/[\\\r\n]/);
		},
	);

	it("issues a new session id and ends the one the browser held", async () => {
		const { app, oidc, sessions } = createTestApp();
		const ada = await signIn(app, oidc, ADA);

		const bob = await signIn(app, oidc, BOB, { cookie: ada.cookie });

		expect(bob.cookie).not.toBe(ada.cookie);
		expect(sessions.ids()).toEqual([bob.cookie.split("=")[1]]);
		await me(app, ada.cookie).expect(401);
		expect((await me(app, bob.cookie).expect(200)).body.user.email).toBe("bob@example.org");
	});

	it("never adopts a session id the browser planted", async () => {
		const { app, oidc } = createTestApp();
		const planted = `${SESSION_COOKIE_NAME}=${"A".repeat(43)}`;

		const { cookie } = await signIn(app, oidc, ADA, { cookie: planted });

		expect(cookie).not.toBe(planted);
	});

	it("refuses a replayed callback", async () => {
		const { app, oidc } = createTestApp();
		const { state, flowCookie } = await startSignIn(app);
		const code = oidc.authorize(state ?? "", ADA);
		await callback(app, { code, state: state ?? "" }, [flowCookie]).expect(302);

		expectSignInError(await callback(app, { code, state: state ?? "" }, [flowCookie]), "failed");
	});

	it.each([
		["without the flow cookie", () => undefined],
		["with another browser's flow cookie", () => `${FLOW_COOKIE_NAME}=${"B".repeat(43)}`],
		["with an empty flow cookie", () => `${FLOW_COOKIE_NAME}=`],
	])("refuses a callback %s (login CSRF)", async (_label, cookie) => {
		const { app, oidc, users } = createTestApp();
		const { state } = await startSignIn(app);
		const code = oidc.authorize(state ?? "", ADA);

		expectSignInError(await callback(app, { code, state: state ?? "" }, [cookie()]), "failed");
		expect(users.all()).toEqual([]);
		expect(oidc.exchanges).toBe(0);
	});

	it("refuses a flow cookie from one sign-in on another's callback", async () => {
		const { app, oidc } = createTestApp();
		const victim = await startSignIn(app);
		const attacker = await startSignIn(app);
		const code = oidc.authorize(attacker.state ?? "", BOB);

		expectSignInError(await callback(app, { code, state: attacker.state ?? "" }, [victim.flowCookie]), "failed");
	});

	it.each<Record<string, string>>([{}, { code: "abc" }, { state: "made-up", code: "abc" }, { state: "", code: "" }])(
		"refuses a callback with query %j",
		async (query) => {
			const { app } = createTestApp();
			const { flowCookie } = await startSignIn(app);

			expectSignInError(await callback(app, query, [flowCookie]), "failed");
		},
	);

	it.each<[string, (oidc: ReturnType<typeof createTestApp>["oidc"], state: string) => Record<string, string>]>([
		["a cancellation", (_oidc, state) => ({ error: "access_denied", state })],
		["a missing email", (oidc, state) => ({ code: oidc.authorize(state, { subject: "x" }), state })],
		["a refused code", (oidc, state) => (oidc.authorize(state, ADA), { code: "forged", state })],
	])("sends the return path back with %s, so the instructor can try again", async (_label, query) => {
		const { app, oidc } = createTestApp();
		const { state, flowCookie } = await startSignIn(app, "/EducatorHome/collections/7?tab=questions");

		const res = await callback(app, query(oidc, state ?? ""), [flowCookie]);

		const location = new URL(String(res.headers.location), "http://web.test");
		expect(location.pathname).toBe("/");
		expect(location.searchParams.get("returnTo")).toBe("/EducatorHome/collections/7?tab=questions");
		expect(issuedCookie(res, SESSION_COOKIE_NAME)).toBeUndefined();
	});

	it("leaves the return path out for the default page and before the sign-in is matched", async () => {
		const { app, oidc } = createTestApp();
		const plain = await startSignIn(app);
		expectSignInError(
			await callback(app, { error: "access_denied", state: plain.state ?? "" }, [plain.flowCookie]),
			"cancelled",
		);

		const other = await startSignIn(app, "/EducatorHome/x");
		const code = oidc.authorize(other.state ?? "", ADA);
		// No flow cookie: the sign-in is not this browser's, so nothing of it is echoed.
		expectSignInError(await callback(app, { code, state: other.state ?? "" }, []), "failed");
	});

	it("reports a cancellation at the provider without repeating its text", async () => {
		const { app } = createTestApp();
		const { state, flowCookie } = await startSignIn(app);

		const res = await callback(
			app,
			{ error: "access_denied", error_description: "<b>User said no</b>", state: state ?? "" },
			[flowCookie],
		);

		expectSignInError(res, "cancelled");
		expect(res.text).not.toContain("User said no");
	});

	it("reports the provider being unreachable during the exchange, and logs it", async () => {
		const log = vi.fn();
		const { app, oidc } = createTestApp({ errors: { log } });
		const { state, flowCookie } = await startSignIn(app);
		const code = oidc.authorize(state ?? "", ADA);
		oidc.outage = true;

		expectSignInError(await callback(app, { code, state: state ?? "" }, [flowCookie]), "unavailable");
		expect(log).toHaveBeenCalledTimes(1);
	});

	it("logs a provider or token error in full, not through the outage throttle", async () => {
		const log = vi.fn();
		const { app, oidc } = createTestApp({ errors: { log } });
		for (let attempt = 0; attempt < 2; attempt++) {
			const { state, flowCookie } = await startSignIn(app);
			oidc.authorize(state ?? "", ADA);
			await callback(app, { code: "forged", state: state ?? "" }, [flowCookie]);
		}

		expect(log).toHaveBeenCalledTimes(2);
		expect(log.mock.calls[0][0]).toMatch(/^Sign-in failed \(failed\): Error: invalid_grant/);
	});

	it("reports failed for a code the provider refuses, and logs it without the code", async () => {
		const log = vi.fn();
		const { app, oidc } = createTestApp({ errors: { log } });
		const { state, flowCookie } = await startSignIn(app);
		oidc.authorize(state ?? "", ADA);

		expectSignInError(await callback(app, { code: "forged-code", state: state ?? "" }, [flowCookie]), "failed");
		expect(log).toHaveBeenCalledTimes(1);
		expect(log.mock.calls[0][0]).not.toContain("forged-code");
	});

	it("reports email_missing when the provider shares no email", async () => {
		const { app, oidc, users } = createTestApp();
		const { state, flowCookie } = await startSignIn(app);
		const code = oidc.authorize(state ?? "", { subject: "no-email", name: "Nobody" });

		expectSignInError(await callback(app, { code, state: state ?? "" }, [flowCookie]), "email_missing");
		expect(users.all()).toEqual([]);
	});

	it("reports email_conflict for another identity with the same email, keeping the existing session", async () => {
		const { app, oidc } = createTestApp();
		const ada = await signIn(app, oidc, ADA);
		const { state, flowCookie } = await startSignIn(app);
		const code = oidc.authorize(state ?? "", { subject: "other", email: "Ada@Example.org" });

		const res = await callback(app, { code, state: state ?? "" }, [flowCookie, ada.cookie]);

		expectSignInError(res, "email_conflict");
		await me(app, ada.cookie).expect(200);
	});

	it("reports unavailable when Postgres is unreachable", async () => {
		const postgres = createPostgres(`postgres://u:p@127.0.0.1:${await closedPort()}/db`);
		try {
			const { app, oidc } = createTestApp({ users: createUserStore(postgres.db) });
			const { state, flowCookie } = await startSignIn(app);
			const code = oidc.authorize(state ?? "", ADA);

			const started = Date.now();
			expectSignInError(await callback(app, { code, state: state ?? "" }, [flowCookie]), "unavailable");
			expect(Date.now() - started).toBeLessThan(2500);
		} finally {
			await postgres.close();
		}
	});
});

describe("removed password routes", () => {
	it.each([
		["post", "/api/auth/register"],
		["post", "/api/auth/login"],
	] as const)("%s %s needs a session like any unknown /api path, and is 404 with one", async (method, path) => {
		const { app, oidc } = createTestApp();
		const body = { email: "ada@example.org", password: "Correct-h0rse", displayName: "Ada" };

		await request(app)[method](path).send(body).expect(401);
		const { cookie } = await signIn(app, oidc);
		const res = await request(app)[method](path).set("Cookie", cookie).send(body);
		expect(res.status).toBe(404);
		expect(res.body).toEqual({ error: "Not found" });
	});
});

describe("session lifetime", () => {
	const DAY = 24 * 3600;

	it("never sets a cookie Max-Age past the session's absolute cap, and signs out once it passes", async () => {
		let now = Date.parse("2026-11-01T09:00:00Z");
		const sessions = createMemorySessionStore(() => now, { ttlSeconds: 7 * DAY, maxAgeSeconds: 30 * DAY });
		const { app, oidc } = createTestApp({ sessions, cookie: { secure: false, maxAgeSeconds: 7 * DAY } });
		const { cookie } = await signIn(app, oidc);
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

	it("gives the sign-in cookie the shorter of the idle lifetime and the cap", async () => {
		const sessions = createMemorySessionStore(Date.now, { ttlSeconds: 7 * DAY, maxAgeSeconds: 3600 });
		const { app, oidc } = createTestApp({ sessions, cookie: { secure: false, maxAgeSeconds: 7 * DAY } });

		const { res } = await signIn(app, oidc);

		const header = setCookies(res).find((value) => value.startsWith(`${SESSION_COOKIE_NAME}=`));
		expect(header).toContain("Max-Age=3600");
	});
});

describe("POST /api/auth/logout", () => {
	it("answers 204, ends the session and clears the cookie", async () => {
		const { app, oidc, sessions } = createTestApp();
		const { cookie } = await signIn(app, oidc);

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
		const { app, oidc } = createTestApp();
		const { cookie } = await signIn(app, oidc);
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
		const { app, oidc } = createTestApp();
		const { cookie } = await signIn(app, oidc);

		const res = await me(app, cookie);

		expect(res.status).toBe(200);
		expect(authUserResponseSchema.parse(res.body).user).toMatchObject({ email: "ada@example.org" });
		expect(Object.keys(res.body.user).sort()).toEqual(["displayName", "email", "id"]);
		expect(res.text).not.toContain(ADA.subject);
		expect(res.headers["cache-control"]).toBe("no-store");
		expect(issuedCookie(res, SESSION_COOKIE_NAME)).toBe(cookie);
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
		const { app, oidc, users, sessions } = createTestApp();
		const { cookie } = await signIn(app, oidc);
		users.delete(users.all()[0].id);

		await me(app, cookie).expect(401);

		expect(sessions.ids()).toEqual([]);
	});
});

describe("CSRF defences", () => {
	it("refuses a form-encoded or text/plain logout, and one with no Content-Type, with 415", async () => {
		const { app, oidc } = createTestApp();
		const { cookie } = await signIn(app, oidc);

		for (const send of [
			(req: request.Test) => req.type("form").send({ a: "1" }),
			(req: request.Test) => req.set("Content-Type", "text/plain").send("{}"),
			(req: request.Test) => req,
		]) {
			const res = await send(request(app).post("/api/auth/logout").set("Cookie", cookie));
			expect(res.status).toBe(415);
			expect(res.body).toEqual({ error: "Requests must be sent as application/json." });
		}
		await me(app, cookie).expect(200);
	});

	it("sends no CORS headers", async () => {
		const { app } = createTestApp();

		const res = await request(app)
			.options("/api/auth/logout")
			.set("Origin", "https://evil.example")
			.set("Access-Control-Request-Method", "POST");

		expect(res.headers["access-control-allow-origin"]).toBeUndefined();
		expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
	});
});

describe("when Valkey is unreachable", () => {
	function appOnRedis(redisUrl: string) {
		const redis = createRequestRedisConnection(redisUrl, "test");
		redis.on("error", () => undefined);
		const oidc = createFakeOidc();
		const app = createApp({
			health: async () => ({ healthy: true, body: { status: "ok", checks: { postgres: "ok", redis: "ok" } } }),
			auth: createAuthService({
				users: createMemoryUserStore(),
				sessions: createRedisSessionStore(redis, { ttlSeconds: 60, keyPrefix: "engageed:test:" }),
				flows: createRedisSignInFlowStore(redis, { keyPrefix: "engageed:test:" }),
				oidc,
				limiter: createRedisRateLimiter(redis),
				limits: DEFAULT_LIMITS,
			}),
			cookie: TEST_COOKIE,
			errors: { log: () => undefined },
		});
		return { app, close: () => redis.disconnect() };
	}

	function expectPrompt(started: number) {
		expect(Date.now() - started).toBeLessThan(2500);
	}

	async function expect503(res: Response, started: number) {
		expect(res.status).toBe(503);
		expect(res.type).toBe("application/json");
		expect(res.body).toEqual({ error: "Service temporarily unavailable. Try again shortly." });
		expectPrompt(started);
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
	])("fails closed and promptly when the connection is %s", async (_case, server) => {
		const { url, close: closeServer } = await server();
		const { app, close } = appOnRedis(url);
		try {
			let started = Date.now();
			const login = await request(app).get("/api/auth/login");
			expectSignInError(login, "unavailable");
			expect(issuedCookie(login, FLOW_COOKIE_NAME)).toBeUndefined();
			expectPrompt(started);

			started = Date.now();
			const back = await callback(app, { code: "c", state: "s" }, [`${FLOW_COOKIE_NAME}=${"B".repeat(43)}`]);
			expectSignInError(back, "unavailable");
			expectPrompt(started);

			started = Date.now();
			await expect503(await me(app, `engageed_session=${"A".repeat(43)}`), started);

			started = Date.now();
			await expect503(await logout(app, `engageed_session=${"A".repeat(43)}`), started);
		} finally {
			close();
			await closeServer();
		}
	});
});
