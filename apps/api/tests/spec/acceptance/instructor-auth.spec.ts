import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import request, { type Response } from "supertest";
import type { Express } from "express";
import { authUserResponseSchema, errorResponseSchema } from "@engageed/shared";
import { createApp } from "../../../src/app";
import { loadConfig } from "../../../src/config";
import { createAuthService } from "../../../src/services/auth";
import { createRedisRateLimiter } from "../../../src/services/rate-limit";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createRedisSessionStore } from "../../../src/services/sessions";
import {
	createMemoryRateLimiter,
	createMemoryUserStore,
	createTestApp,
	DEFAULT_LIMITS,
	fastPasswords,
	TEST_COOKIE,
} from "../../support/auth";
import { closedPort, silentServer } from "../../support/services";

// Acceptance tests for F3 "Instructor sign-in", written from the acceptance
// criteria. Each describe block names the criterion it checks. The app is the
// real one over the in-memory stores in tests/support; the live variant runs
// the same flows against Postgres and Valkey.

const PASSWORD = "Correct-h0rse!";
const unique = (label = "user") => `${label}-${randomBytes(4).toString("hex")}@example.org`;
const person = (overrides: Partial<{ email: string; displayName: string; password: string }> = {}) => ({
	email: unique(),
	displayName: "Ada Lovelace",
	password: PASSWORD,
	...overrides,
});

const register = (app: Express, body: unknown) => request(app).post("/api/auth/register").send(body as object);
const login = (app: Express, body: unknown, cookie?: string) => {
	const req = request(app).post("/api/auth/login");
	if (cookie) {
		req.set("Cookie", cookie);
	}
	return req.send(body as object);
};
const logout = (app: Express, cookie?: string) => {
	const req = request(app).post("/api/auth/logout");
	if (cookie) {
		req.set("Cookie", cookie);
	}
	return req.send({});
};
const me = (app: Express, cookie?: string) => {
	const req = request(app).get("/api/auth/me");
	return cookie ? req.set("Cookie", cookie) : req;
};

function setCookieHeaders(res: Response): string[] {
	const header = res.headers["set-cookie"] as unknown;
	if (Array.isArray(header)) {
		return header;
	}
	return typeof header === "string" ? [header] : [];
}

/** Set-Cookie headers that set a non-empty value (ignores clearing cookies). */
function issuedCookies(res: Response): string[] {
	return setCookieHeaders(res).filter((value) => {
		const pair = value.split(";")[0];
		const v = pair.slice(pair.indexOf("=") + 1);
		return v !== "" && !/expires=thu, 01 jan 1970/i.test(value);
	});
}

/** The `name=value` of the one session cookie a login set. */
function sessionPair(res: Response): string {
	const issued = issuedCookies(res);
	expect(issued, `expected exactly one cookie in ${JSON.stringify(setCookieHeaders(res))}`).toHaveLength(1);
	return issued[0].split(";")[0];
}

function cookieAttributes(header: string): Map<string, string> {
	const [, ...attributes] = header.split(";").map((part) => part.trim());
	return new Map(
		attributes.map((attribute) => {
			const [key, ...rest] = attribute.split("=");
			return [key.toLowerCase(), rest.join("=")];
		}),
	);
}

function expectJsonError(res: Response, status?: number) {
	if (status !== undefined) {
		expect(res.status).toBe(status);
	}
	expect(res.status).toBeGreaterThanOrEqual(400);
	expect(res.type).toBe("application/json");
	expect(res.text).not.toMatch(/<html|<!doctype|<pre>/i);
	expect(errorResponseSchema.safeParse(res.body).success, `body ${res.text}`).toBe(true);
}

async function registered(app: Express, overrides: Parameters<typeof person>[0] = {}) {
	const body = person(overrides);
	const res = await register(app, body).expect(201);
	return { ...body, user: res.body.user as { id: string; email: string; displayName: string } };
}

async function signIn(app: Express, who: { email: string; password: string }) {
	const res = await login(app, { email: who.email, password: who.password }).expect(200);
	return sessionPair(res);
}

describe("AC1: register creates the account without signing in", () => {
	it("answers 201 { user: { id, email, displayName } }, sets no cookie, and /me stays 401", async () => {
		const { app } = createTestApp();
		const body = person({ email: unique("ac1") });

		const res = await register(app, body);

		expect(res.status).toBe(201);
		expect(authUserResponseSchema.strict().parse(res.body)).toEqual({
			user: { id: expect.any(String), email: body.email, displayName: body.displayName },
		});
		expect(Object.keys(res.body.user).sort()).toEqual(["displayName", "email", "id"]);
		expect(issuedCookies(res)).toEqual([]);

		const cookies = setCookieHeaders(res).map((value) => value.split(";")[0]).join("; ");
		expectJsonError(await me(app, cookies || undefined), 401);
	});
});

describe("AC2: an email can only be registered once", () => {
	it.each([
		["upper case", (email: string) => email.toUpperCase()],
		["mixed case", (email: string) => email[0].toUpperCase() + email.slice(1)],
		["surrounding spaces", (email: string) => `  ${email}  `],
		["spaces and case", (email: string) => ` \t${email.toUpperCase()} `],
	])("answers 409 { error } for the same email with %s, leaving one account", async (_label, variant) => {
		const { app, users } = createTestApp();
		const first = await registered(app, { email: unique("ac2") });

		const res = await register(app, person({ email: variant(first.email), displayName: "Impostor" }));

		expectJsonError(res, 409);
		expect(users.all()).toHaveLength(1);
		expect(users.all()[0].displayName).toBe("Ada Lovelace");
	});

	it("answers 409 to the exact same request sent twice (double submit)", async () => {
		const { app, users } = createTestApp();
		const body = person();

		const [a, b] = await Promise.all([register(app, body), register(app, body)]);

		expect([a.status, b.status].sort()).toEqual([201, 409]);
		expect(users.all()).toHaveLength(1);
	});
});

describe("AC3: invalid input answers 400 { error: string }", () => {
	const longPassword = `Aa1!${"x".repeat(125)}`; // 129 characters
	const cases: Array<[string, unknown]> = [
		["a malformed email (no @)", person({ email: "not-an-email" })],
		["a malformed email (no domain)", person({ email: "ada@" })],
		["a malformed email (spaces inside)", person({ email: "ada lovelace@example.org" })],
		["an empty email", person({ email: "" })],
		["a password of 7 characters", person({ password: "Aa1!aaa" })],
		["a password without an upper-case letter", person({ password: "correct-h0rse!" })],
		["a password without a lower-case letter", person({ password: "CORRECT-H0RSE!" })],
		["a password without a digit", person({ password: "Correct-horse!" })],
		["a password without a symbol", person({ password: "CorrectH0rse" })],
		["a password of 129 characters", person({ password: longPassword })],
		["an empty display name", person({ displayName: "" })],
		["a whitespace-only display name", person({ displayName: "   " })],
		["an 81-character display name", person({ displayName: "x".repeat(81) })],
		["a missing email", { displayName: "Ada", password: PASSWORD }],
		["a missing display name", { email: unique(), password: PASSWORD }],
		["a missing password", { email: unique(), displayName: "Ada" }],
		["an empty object", {}],
		["a number where the email goes", { ...person(), email: 42 }],
		["an array where the password goes", { ...person(), password: [PASSWORD] }],
		["a JSON array body", [person()]],
	];

	it.each(cases)("register refuses %s", async (_label, body) => {
		const { app, users } = createTestApp();
		const res = await register(app, body);
		expectJsonError(res, 400);
		expect(typeof res.body.error).toBe("string");
		expect(users.all()).toEqual([]);
	});

	it.each([
		["a JSON string", '"hello"'],
		["JSON null", "null"],
		["a JSON number", "42"],
		["malformed JSON", '{"email": '],
		["an empty body", ""],
	])("register refuses a non-object body: %s", async (_label, raw) => {
		const { app, users } = createTestApp();
		const res = await request(app).post("/api/auth/register").set("Content-Type", "application/json").send(raw);
		expectJsonError(res, 400);
		expect(users.all()).toEqual([]);
	});

	it.each<[string, unknown]>([
		["a malformed email", { email: "nope", password: PASSWORD }],
		["a missing password", { email: unique() }],
		["an empty password", { email: unique(), password: "" }],
		["a missing email", { password: PASSWORD }],
		["a JSON array body", [{ email: unique(), password: PASSWORD }]],
	])("login refuses %s with 400", async (_label, body) => {
		const { app, sessions } = createTestApp();
		const res = await login(app, body);
		expectJsonError(res, 400);
		expect(sessions.ids()).toEqual([]);
	});

	it("accepts the boundaries: 8- and 128-character passwords, an 80-character name, plus addressing", async () => {
		const { app } = createTestApp();
		await register(app, person({ password: "Aa1!aaaa" })).expect(201);
		const longest = `Aa1!${"x".repeat(124)}`;
		expect(longest).toHaveLength(128);
		const who = await registered(app, { password: longest, displayName: "y".repeat(80), email: unique("k1234567+test") });
		await signIn(app, who);
	});
});

describe("AC4: login sets a hardened session cookie", () => {
	it("answers 200 { user } and sets an HttpOnly, SameSite=Lax, Path=/ cookie", async () => {
		const { app } = createTestApp();
		const who = await registered(app);

		const res = await login(app, { email: who.email, password: PASSWORD });

		expect(res.status).toBe(200);
		expect(authUserResponseSchema.parse(res.body)).toEqual({ user: who.user });
		const [header] = issuedCookies(res);
		const attributes = cookieAttributes(header);
		expect(attributes.has("httponly")).toBe(true);
		expect(attributes.get("samesite")?.toLowerCase()).toBe("lax");
		expect(attributes.get("path")).toBe("/");
		expect(attributes.has("domain")).toBe(false);
		// The value is opaque: not the user id, the email or anything guessable.
		const value = header.split(";")[0].split("=").slice(1).join("=");
		expect(value).not.toContain(who.user.id);
		expect(value.length).toBeGreaterThanOrEqual(22);
	});

	it("marks the cookie Secure when COOKIE_SECURE is on, and the secure cookie works for /me", async () => {
		const config = loadConfig({ COOKIE_SECURE: "true" });
		const { app } = createTestApp({ cookie: { secure: config.cookieSecure, maxAgeSeconds: config.sessionTtlSeconds } });
		const who = await registered(app);

		const res = await login(app, { email: who.email, password: PASSWORD }).expect(200);

		const [header] = issuedCookies(res);
		const attributes = cookieAttributes(header);
		expect(attributes.has("secure")).toBe(true);
		expect(attributes.has("httponly")).toBe(true);
		expect(attributes.get("samesite")?.toLowerCase()).toBe("lax");
		expect(attributes.get("path")).toBe("/");
		const meRes = await me(app, header.split(";")[0]).expect(200);
		expect(meRes.body).toEqual({ user: who.user });
	});

	it("does not mark the cookie Secure when COOKIE_SECURE is off", async () => {
		const config = loadConfig({ COOKIE_SECURE: "false" });
		const { app } = createTestApp({ cookie: { secure: config.cookieSecure, maxAgeSeconds: config.sessionTtlSeconds } });
		const who = await registered(app);
		const res = await login(app, { email: who.email, password: PASSWORD }).expect(200);
		expect(cookieAttributes(issuedCookies(res)[0]).has("secure")).toBe(false);
	});

	it("accepts the email in a different case and with surrounding spaces", async () => {
		const { app } = createTestApp();
		const who = await registered(app);
		await login(app, { email: ` ${who.email.toUpperCase()} `, password: PASSWORD }).expect(200);
	});
});

describe("AC5: wrong password and unknown email are indistinguishable", () => {
	it("answers the same status, body and cookies for both", async () => {
		const { app } = createTestApp();
		const who = await registered(app);

		const wrongPassword = await login(app, { email: who.email, password: "Wrong-h0rse!" });
		const unknownEmail = await login(app, { email: unique("nobody"), password: "Wrong-h0rse!" });

		expect(wrongPassword.status).toBe(unknownEmail.status);
		expect(wrongPassword.status).toBeGreaterThanOrEqual(400);
		expect(wrongPassword.status).toBeLessThan(500);
		expect(wrongPassword.body).toEqual(unknownEmail.body);
		expect(wrongPassword.text).toBe(unknownEmail.text);
		expectJsonError(wrongPassword);
		expect(issuedCookies(wrongPassword)).toEqual([]);
		expect(issuedCookies(unknownEmail)).toEqual([]);
	});

	it("does not accept the password in a different case", async () => {
		const { app } = createTestApp();
		const who = await registered(app);
		expectJsonError(await login(app, { email: who.email, password: PASSWORD.toUpperCase() }), 401);
	});
});

describe("AC6: /me", () => {
	it("returns the same user as login with the cookie", async () => {
		const { app } = createTestApp();
		const who = await registered(app);
		const loginRes = await login(app, { email: who.email, password: PASSWORD }).expect(200);

		const res = await me(app, sessionPair(loginRes));

		expect(res.status).toBe(200);
		expect(res.body).toEqual(loginRes.body);
		expect(res.body).toEqual({ user: who.user });
	});

	it.each([
		["no cookie", undefined],
		["a made-up short value", "engageed_session=abc"],
		["a made-up well-formed value", `engageed_session=${randomBytes(32).toString("base64url")}`],
		["an empty value", "engageed_session="],
		["the user id as the value", "engageed_session=0f8fad5b-d9cb-469f-a165-70867728950e"],
		["an unrelated cookie", "other=1"],
	])("answers 401 { error } with %s", async (_label, cookie) => {
		const { app } = createTestApp();
		await registered(app);
		expectJsonError(await me(app, cookie), 401);
	});

	it("keeps two instructors' sessions apart", async () => {
		const { app } = createTestApp();
		const a = await registered(app, { displayName: "A" });
		const b = await registered(app, { displayName: "B" });
		const [ca, cb] = [await signIn(app, a), await signIn(app, b)];

		expect((await me(app, ca).expect(200)).body.user).toEqual(a.user);
		expect((await me(app, cb).expect(200)).body.user).toEqual(b.user);
	});
});

describe("AC7: logout ends the session on the server", () => {
	it("answers 204 and the old cookie value no longer works", async () => {
		const { app } = createTestApp();
		const who = await registered(app);
		const cookie = await signIn(app, who);
		await me(app, cookie).expect(200);

		const res = await logout(app, cookie);

		expect(res.status).toBe(204);
		expect(res.text).toBe("");
		// Replay the value the client held before logout: the server must refuse it.
		expectJsonError(await me(app, cookie), 401);
	});

	it("ends only that session: another device's session for the same user still works", async () => {
		const { app } = createTestApp();
		const who = await registered(app);
		const phone = await signIn(app, who);
		const laptop = await signIn(app, who);

		await logout(app, phone).expect(204);

		expectJsonError(await me(app, phone), 401);
		await me(app, laptop).expect(200);
	});

	it("answers 204 without a session, with a made-up session, and when repeated", async () => {
		const { app } = createTestApp();
		await logout(app).expect(204);
		await logout(app, `engageed_session=${randomBytes(32).toString("base64url")}`).expect(204);

		const who = await registered(app);
		const cookie = await signIn(app, who);
		await logout(app, cookie).expect(204);
		await logout(app, cookie).expect(204);
	});

	it("allows signing in again after logout", async () => {
		const { app } = createTestApp();
		const who = await registered(app);
		await logout(app, await signIn(app, who)).expect(204);
		await me(app, await signIn(app, who)).expect(200);
	});
});

describe("AC8: session ids are fresh on every login (no fixation)", () => {
	it("issues a different session id on each login", async () => {
		const { app } = createTestApp();
		const who = await registered(app);

		const ids = new Set<string>();
		for (let i = 0; i < 5; i++) {
			ids.add(await signIn(app, who));
		}

		expect(ids.size).toBe(5);
	});

	it("never adopts a session id the client supplied before login", async () => {
		const { app } = createTestApp();
		const who = await registered(app);
		const planted = randomBytes(32).toString("base64url");

		const res = await login(app, { email: who.email, password: PASSWORD }, `engageed_session=${planted}`).expect(200);

		const issued = sessionPair(res);
		expect(issued.split("=").slice(1).join("=")).not.toBe(planted);
		expectJsonError(await me(app, `engageed_session=${planted}`), 401);
		await me(app, issued).expect(200);
	});

	it("replaces a valid session the client already held instead of reusing it", async () => {
		const { app } = createTestApp();
		const attacker = await registered(app, { displayName: "Attacker" });
		const victim = await registered(app, { displayName: "Victim" });
		const planted = await signIn(app, attacker);

		const res = await login(app, { email: victim.email, password: PASSWORD }, planted).expect(200);

		const issued = sessionPair(res);
		expect(issued).not.toBe(planted);
		// The planted id must not now identify the victim.
		const plantedMe = await me(app, planted);
		if (plantedMe.status === 200) {
			expect(plantedMe.body.user.id).not.toBe(victim.user.id);
		} else {
			expectJsonError(plantedMe, 401);
		}
		expect((await me(app, issued).expect(200)).body.user).toEqual(victim.user);
	});
});

describe("AC9: repeated failed logins are rate-limited", () => {
	function clockedApp() {
		let now = Date.parse("2026-11-16T09:00:00Z");
		const limiter = createMemoryRateLimiter(() => now);
		const { app } = createTestApp({ limiter });
		return { app, advance: (ms: number) => void (now += ms) };
	}

	async function failUntilLimited(app: Express, email: string): Promise<Response> {
		for (let attempt = 1; attempt <= 50; attempt++) {
			const res = await login(app, { email, password: `Wrong-h0rse-${attempt}` });
			if (res.status === 429) {
				return res;
			}
			expectJsonError(res, 401);
		}
		throw new Error("50 failed logins were never refused with 429");
	}

	it("refuses with 429 and Retry-After once the limit is passed, then refuses the right password too", async () => {
		const { app } = clockedApp();
		const who = await registered(app);

		const limited = await failUntilLimited(app, who.email);

		expectJsonError(limited, 429);
		const retryAfter = Number(limited.headers["retry-after"]);
		expect(Number.isInteger(retryAfter)).toBe(true);
		expect(retryAfter).toBeGreaterThan(0);

		const correct = await login(app, { email: who.email, password: PASSWORD });
		expectJsonError(correct, 429);
		expect(Number(correct.headers["retry-after"])).toBeGreaterThan(0);
		expect(issuedCookies(correct)).toEqual([]);
	});

	it("counts the email case-insensitively, so changing case does not reset the count", async () => {
		const { app } = clockedApp();
		const who = await registered(app);
		await failUntilLimited(app, who.email);

		expectJsonError(await login(app, { email: who.email.toUpperCase(), password: PASSWORD }), 429);
		expectJsonError(await login(app, { email: ` ${who.email} `, password: PASSWORD }), 429);
	});

	it("lets the correct password in again once the window has ended", async () => {
		const { app, advance } = clockedApp();
		const who = await registered(app);
		const limited = await failUntilLimited(app, who.email);
		const retryAfter = Number(limited.headers["retry-after"]);

		advance(Math.max(0, retryAfter - 2) * 1000);
		expectJsonError(await login(app, { email: who.email, password: PASSWORD }), 429);

		advance(3000);
		await login(app, { email: who.email, password: PASSWORD }).expect(200);
	});

	it("does not lock a different account from the same address", async () => {
		const { app } = clockedApp();
		const victim = await registered(app);
		const other = await registered(app, { displayName: "Other" });
		await failUntilLimited(app, victim.email);

		const res = await login(app, { email: other.email, password: PASSWORD });

		expect(res.status).toBe(200);
		expect(res.body.user).toEqual(other.user);
	});

	it("does not lock the same account from a different address behind a trusted proxy", async () => {
		const { app } = createTestApp({ trustProxy: 1 });
		const who = await registered(app);
		for (let i = 0; i < 50; i++) {
			const res = await login(app, { email: who.email, password: "Wrong-h0rse!" }).set("X-Forwarded-For", "203.0.113.7");
			if (res.status === 429) break;
		}
		expect((await login(app, { email: who.email, password: PASSWORD }).set("X-Forwarded-For", "203.0.113.7")).status).toBe(429);

		await login(app, { email: who.email, password: PASSWORD }).set("X-Forwarded-For", "198.51.100.9").expect(200);
	});
});

describe("AC10: state-changing auth requests must be application/json", () => {
	const nonJson: Array<[string, (req: request.Test, body: Record<string, string>) => request.Test]> = [
		["form-encoded", (req, body) => req.type("form").send(body)],
		["text/plain", (req, body) => req.set("Content-Type", "text/plain").send(JSON.stringify(body))],
		["text/plain with a JSON-looking parameter", (req, body) => req.set("Content-Type", "text/plain; x=application/json").send(JSON.stringify(body))],
		["multipart/form-data", (req, body) => Object.entries(body).reduce((r, [k, v]) => r.field(k, v), req)],
		["no Content-Type", (req) => req],
	];

	it.each(nonJson)("register sent as %s is rejected and creates no account", async (_label, send) => {
		const { app, users } = createTestApp();
		const res = await send(request(app).post("/api/auth/register"), person());
		expectJsonError(res);
		expect(res.status).toBeLessThan(500);
		expect(users.all()).toEqual([]);
	});

	it.each(nonJson)("login sent as %s is rejected and signs nobody in", async (_label, send) => {
		const { app, sessions } = createTestApp();
		const who = await registered(app);
		const res = await send(request(app).post("/api/auth/login"), { email: who.email, password: PASSWORD });
		expectJsonError(res);
		expect(res.status).toBeLessThan(500);
		expect(issuedCookies(res)).toEqual([]);
		expect(sessions.ids()).toEqual([]);
	});

	it.each(nonJson)("logout sent as %s is rejected and leaves the session working", async (_label, send) => {
		const { app } = createTestApp();
		const who = await registered(app);
		const cookie = await signIn(app, who);
		const res = await send(request(app).post("/api/auth/logout").set("Cookie", cookie), {});
		expectJsonError(res);
		expect(res.status).toBeLessThan(500);
		await me(app, cookie).expect(200);
	});

	it("does not count rejected non-JSON logins towards the rate limit", async () => {
		const { app } = createTestApp();
		const who = await registered(app);
		for (let i = 0; i < 10; i++) {
			await request(app).post("/api/auth/login").type("form").send({ email: who.email, password: "Wrong-h0rse!" });
		}
		await login(app, { email: who.email, password: PASSWORD }).expect(200);
	});
});

describe("AC11: no secrets in responses, every error is JSON", () => {
	const SECRET = "Unmistakable-S3cret!";
	const hashPattern = /\$argon2|passwordHash|password_hash/i;

	function expectNoSecret(res: Response) {
		const headers = JSON.stringify(res.headers);
		for (const text of [res.text ?? "", headers]) {
			expect(text).not.toContain(SECRET);
			expect(text).not.toMatch(hashPattern);
		}
	}

	it("never echoes the password or a hash across a full flow, including failures", async () => {
		const { app, users } = createTestApp();
		const email = unique("secret");
		const responses: Response[] = [];

		responses.push(await register(app, { email, displayName: "S", password: SECRET }));
		const storedHash = users.all()[0].passwordHash;
		responses.push(await register(app, { email, displayName: "S", password: SECRET })); // 409
		responses.push(await register(app, { email: unique(), displayName: "S", password: `${SECRET}${"x".repeat(120)}` })); // 400 too long
		responses.push(await register(app, { email: "bad", displayName: "S", password: SECRET })); // 400
		responses.push(await register(app, { email: unique(), displayName: "", password: SECRET })); // 400
		responses.push(await login(app, { email, password: `${SECRET}-wrong` })); // 401
		responses.push(await login(app, { email: unique(), password: SECRET })); // 401
		responses.push(await login(app, { email, password: `${SECRET}${"y".repeat(130)}` })); // 400 too long
		const ok = await login(app, { email, password: SECRET });
		responses.push(ok);
		const cookie = sessionPair(ok);
		responses.push(await me(app, cookie));
		responses.push(await logout(app, cookie));
		responses.push(await me(app, cookie));
		responses.push(
			await request(app).post("/api/auth/login").type("form").send({ email, password: SECRET }),
		);

		for (const res of responses) {
			expectNoSecret(res);
			expect(res.text ?? "").not.toContain(storedHash);
			if (res.status >= 400) {
				expectJsonError(res);
			}
		}
	});

	it.each<[string, (app: Express) => request.Test]>([
		["an unknown auth route", (app) => request(app).get("/api/auth/nope")],
		["GET on the login route", (app) => request(app).get("/api/auth/login")],
		["PUT on the register route", (app) => request(app).put("/api/auth/register").send({})],
		["malformed JSON", (app) => request(app).post("/api/auth/login").set("Content-Type", "application/json").send("{oops")],
		["an oversized body", (app) => request(app).post("/api/auth/register").send({ ...person(), pad: "x".repeat(2_000_000) })],
		["an unsupported charset", (app) => request(app).post("/api/auth/login").set("Content-Type", "application/json; charset=utf-7").send("{}")],
	])("answers %s with a JSON error, not HTML", async (_label, send) => {
		const { app } = createTestApp();
		const res = await send(app);
		expectJsonError(res);
		expect(res.status).toBeLessThan(500);
	});
});

describe("AC12: unknown body fields cannot set columns", () => {
	it("ignores id, passwordHash, createdAt and other extras on register", async () => {
		const { app, users } = createTestApp();
		const chosenId = "11111111-1111-4111-8111-111111111111";
		const chosenHash = "$argon2id$v=19$m=1024,t=1,p=1$AAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
		const body = {
			...person(),
			id: chosenId,
			passwordHash: chosenHash,
			password_hash: chosenHash,
			createdAt: "2000-01-01T00:00:00Z",
			role: "admin",
			isAdmin: true,
		};

		const res = await register(app, body);

		// Either rejected outright or accepted with the extras ignored.
		if (res.status !== 201) {
			expectJsonError(res, 400);
			expect(users.all()).toEqual([]);
			return;
		}
		expect(res.body.user.id).not.toBe(chosenId);
		expect(Object.keys(res.body.user).sort()).toEqual(["displayName", "email", "id"]);
		const [stored] = users.all();
		expect(stored.id).not.toBe(chosenId);
		expect(stored.passwordHash).not.toBe(chosenHash);
		expect(Object.keys(stored).sort()).toEqual(["displayName", "email", "id", "passwordHash"]);
		await login(app, { email: body.email, password: PASSWORD }).expect(200);
	});

	it("does not let extra fields on login change who is signed in", async () => {
		const { app } = createTestApp();
		const a = await registered(app, { displayName: "A" });
		const b = await registered(app, { displayName: "B" });

		const res = await login(app, { email: a.email, password: PASSWORD, id: b.user.id, userId: b.user.id });

		if (res.status === 200) {
			expect(res.body.user).toEqual(a.user);
			expect((await me(app, sessionPair(res)).expect(200)).body.user).toEqual(a.user);
		} else {
			expectJsonError(res, 400);
		}
	});

	it("does not trust a __proto__ key in the body", async () => {
		const { app, users } = createTestApp();
		const raw = `{"email":"${unique()}","displayName":"P","password":"${PASSWORD}","__proto__":{"id":"x","passwordHash":"y"}}`;
		const res = await request(app).post("/api/auth/register").set("Content-Type", "application/json").send(raw);
		expect([201, 400]).toContain(res.status);
		if (res.status === 201) {
			expect(users.all()[0].id).not.toBe("x");
			expect(users.all()[0].passwordHash).not.toBe("y");
		}
	});
});

describe("AC13: the session store is unavailable", () => {
	type Server = { url: string; close: () => Promise<void> };
	const servers: Array<[string, () => Promise<Server>]> = [
		["refuses connections", async () => ({ url: `redis://127.0.0.1:${await closedPort()}`, close: async () => undefined })],
		[
			"accepts connections but never answers",
			async () => {
				const silent = await silentServer();
				return { url: `redis://127.0.0.1:${silent.port}`, close: silent.close };
			},
		],
	];

	/** As production wires it: sessions and the limiter on one request connection. */
	function appOnRedis(url: string, limiterToo: boolean) {
		const redis = createRequestRedisConnection(url, "acceptance");
		redis.on("error", () => undefined);
		const users = createMemoryUserStore();
		const app = createApp({
			health: async () => ({ healthy: true, body: { status: "ok", checks: { postgres: "ok", redis: "ok" } } }),
			auth: createAuthService({
				users,
				sessions: createRedisSessionStore(redis, { ttlSeconds: 60, keyPrefix: "engageed:acceptance:" }),
				limiter: limiterToo ? createRedisRateLimiter(redis) : createMemoryRateLimiter(),
				passwords: fastPasswords(),
				limits: DEFAULT_LIMITS,
			}),
			cookie: TEST_COOKIE,
			errors: { log: () => undefined },
		});
		return { app, users, close: () => redis.disconnect() };
	}

	async function timed(send: () => Promise<Response>) {
		const started = Date.now();
		const res = await send();
		return { res, ms: Date.now() - started };
	}

	function expectPrompt5xx({ res, ms }: { res: Response; ms: number }) {
		expect(res.status).toBeGreaterThanOrEqual(500);
		expect(res.status).toBeLessThan(600);
		expectJsonError(res);
		expect(ms).toBeLessThan(5000);
	}

	it.each(servers)("with the whole Valkey down (it %s), every auth route answers JSON 5xx promptly", async (_label, start) => {
		const server = await start();
		const { app, close } = appOnRedis(server.url, true);
		try {
			expectPrompt5xx(await timed(() => register(app, person())));
			expectPrompt5xx(await timed(() => login(app, { email: unique(), password: PASSWORD })));
			expectPrompt5xx(await timed(() => me(app, `engageed_session=${randomBytes(32).toString("base64url")}`)));
			expectPrompt5xx(await timed(() => logout(app, `engageed_session=${randomBytes(32).toString("base64url")}`)));
		} finally {
			close();
			await server.close();
		}
	}, 30_000);

	it.each(servers)("when only the session store is down (it %s), a correct login fails with JSON 5xx and no cookie", async (_label, start) => {
		const server = await start();
		const { app, users, close } = appOnRedis(server.url, false);
		try {
			// Seed the account directly: registration does not touch the session store.
			const who = person();
			await register(app, who).expect(201);
			expect(users.all()).toHaveLength(1);

			const result = await timed(() => login(app, { email: who.email, password: PASSWORD }));

			expectPrompt5xx(result);
			expect(issuedCookies(result.res)).toEqual([]);
		} finally {
			close();
			await server.close();
		}
	}, 30_000);
});
