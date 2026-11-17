import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import request, { type Response } from "supertest";
import type { Express } from "express";
import { authUserResponseSchema, errorResponseSchema, signInErrorSchema } from "@engageed/shared";
import { createApp } from "../../../src/app";
import type { OidcConfig } from "../../../src/config";
import { FLOW_COOKIE_NAME } from "../../../src/routes/auth";
import { createAuthService } from "../../../src/services/auth";
import { createOpenIdClient } from "../../../src/services/oidc";
import { createRedisRateLimiter } from "../../../src/services/rate-limit";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createRedisSessionStore } from "../../../src/services/sessions";
import { createRedisSignInFlowStore } from "../../../src/services/sign-in-flows";
import {
	callback,
	createFakeOidc,
	createMemoryRateLimiter,
	createMemorySessionStore,
	createMemorySignInFlowStore,
	createMemoryUserStore,
	createTestApp,
	DEFAULT_LIMITS,
	issuedCookie,
	setCookies,
	signIn,
	startSignIn,
	TEST_COOKIE,
	type FakeIdentity,
} from "../../support/auth";
import { closedPort, silentServer } from "../../support/services";

// Acceptance tests for F3 "Instructor sign-in by single sign-on", from the
// acceptance criteria. Each describe block names the criterion it checks.
// The app is the real one over the in-memory stores and the fake identity
// provider in tests/support; the live variant runs against Postgres and Valkey.

const person = (label = "user"): FakeIdentity => {
	const id = `${label}-${randomBytes(4).toString("hex")}`;
	return { subject: id, email: `${id}@example.org`, name: "Ada Lovelace" };
};

const me = (app: Express, cookie?: string) => {
	const req = request(app).get("/api/auth/me");
	return cookie ? req.set("Cookie", cookie) : req;
};
const logout = (app: Express, cookie?: string) => {
	const req = request(app).post("/api/auth/logout");
	if (cookie) {
		req.set("Cookie", cookie);
	}
	return req.send({});
};

/** Set-Cookie headers that set a non-empty value (ignores clearing cookies). */
function issuedCookies(res: Response): string[] {
	return setCookies(res).filter((value) => {
		const pair = value.split(";")[0];
		return pair.slice(pair.indexOf("=") + 1) !== "" && !/expires=thu, 01 jan 1970/i.test(value);
	});
}

/**
 * A failed sign-in: 302 to `/?signInError=<code>`, plus `&returnTo=<path>`
 * when the failure came after the callback matched its sign-in (pass the
 * path that sign-in started with).
 */
function expectSignInError(res: Response, code: string, returnTo?: string) {
	expect(signInErrorSchema.safeParse(code).success).toBe(true);
	expect(res.status).toBe(302);
	const query = new URLSearchParams({ signInError: code, ...(returnTo === undefined ? {} : { returnTo }) });
	expect(res.headers.location).toBe(`/?${query.toString()}`);
	expect(issuedCookies(res).filter((value) => value.includes("session"))).toEqual([]);
}

describe("AC1: the first sign-in creates the instructor and lands on the return path", () => {
	it("redirects to returnTo with a session cookie, and /me returns { user: { id, email, displayName } }", async () => {
		const { app, oidc, users } = createTestApp();
		const who = person();

		const { res, cookie, id } = await signIn(app, oidc, who, { returnTo: "/EducatorHome" });

		expect(res.headers.location).toBe("/EducatorHome");
		const body = authUserResponseSchema.parse((await me(app, cookie).expect(200)).body);
		expect(body.user).toEqual({ id, email: who.email, displayName: "Ada Lovelace" });
		expect(users.all()).toHaveLength(1);
	});

	it("does not set a session cookie when sign-in only starts", async () => {
		const { app } = createTestApp();

		const { res } = await startSignIn(app);

		expect(issuedCookies(res).filter((value) => value.includes("session"))).toEqual([]);
	});
});

describe("AC2: later sign-ins refresh email and name and keep the instructor", () => {
	it("keeps the id and updates the profile from the provider", async () => {
		const { app, oidc, users } = createTestApp();
		const who = person();
		const first = await signIn(app, oidc, who);

		const second = await signIn(app, oidc, { ...who, email: `NEW.${who.email as string}`, name: "Ada King" });

		expect(second.id).toBe(first.id);
		expect((await me(app, second.cookie).expect(200)).body.user).toEqual({
			id: first.id,
			email: `new.${who.email as string}`,
			displayName: "Ada King",
		});
		expect(users.all()).toHaveLength(1);
	});

	it("falls back to the email's local part when the provider sends no usable name", async () => {
		const { app, oidc } = createTestApp();
		const who = { ...person("noname"), name: undefined };

		const { cookie } = await signIn(app, oidc, who);

		expect((await me(app, cookie).expect(200)).body.user.displayName).toBe(who.subject);
	});
});

describe("AC3: every failed sign-in redirects to /?signInError=<code> with no session", () => {
	it("replayed state", async () => {
		const { app, oidc } = createTestApp();
		const { state, flowCookie } = await startSignIn(app);
		const code = oidc.authorize(state ?? "", person());
		await callback(app, { code, state: state ?? "" }, [flowCookie]).expect(302);

		expectSignInError(await callback(app, { code, state: state ?? "" }, [flowCookie]), "failed");
	});

	it("missing or wrong flow cookie", async () => {
		const { app, oidc } = createTestApp();
		for (const cookie of [undefined, `engageed_signin=${randomBytes(32).toString("base64url")}`]) {
			const { state } = await startSignIn(app);
			const code = oidc.authorize(state ?? "", person());
			expectSignInError(await callback(app, { code, state: state ?? "" }, [cookie]), "failed");
		}
	});

	it("the instructor cancels at the provider", async () => {
		const { app } = createTestApp();
		const { state, flowCookie } = await startSignIn(app);

		const res = await callback(app, { error: "access_denied", error_description: "denied by user", state: state ?? "" }, [
			flowCookie,
		]);

		expectSignInError(res, "cancelled");
		expect(String(res.headers.location)).not.toContain("denied");
	});

	it("the provider shares no email", async () => {
		const { app, oidc } = createTestApp();
		const { state, flowCookie } = await startSignIn(app);
		const code = oidc.authorize(state ?? "", { subject: "s", name: "No Email" });

		expectSignInError(await callback(app, { code, state: state ?? "" }, [flowCookie]), "email_missing");
	});

	it("the email belongs to another identity (no linking)", async () => {
		const { app, oidc, users } = createTestApp();
		const owner = person();
		await signIn(app, oidc, owner);
		const { state, flowCookie } = await startSignIn(app);
		const code = oidc.authorize(state ?? "", { subject: "another", email: owner.email });

		expectSignInError(await callback(app, { code, state: state ?? "" }, [flowCookie]), "email_conflict");
		expect(users.all()).toHaveLength(1);
	});

	it("the provider is unreachable", async () => {
		const { app, oidc } = createTestApp();
		oidc.outage = true;

		expectSignInError((await startSignIn(app)).res, "unavailable");
	});

	it("the provider says the email is not verified (email_verified: false)", async () => {
		const { app, oidc, users } = createTestApp();
		const { state, flowCookie } = await startSignIn(app);
		const code = oidc.authorize(state ?? "", { ...person(), emailVerified: false });

		expectSignInError(await callback(app, { code, state: state ?? "" }, [flowCookie]), "email_missing");
		expect(users.all()).toEqual([]);
	});

	it.each([
		["server_error", "unavailable"],
		["temporarily_unavailable", "unavailable"],
		["invalid_scope", "failed"],
		["unauthorized_client", "failed"],
		["login_required", "failed"],
	])("the provider answers error=%s: %s, without passing its text on", async (error, code) => {
		const { app, oidc } = createTestApp();
		const { state, flowCookie } = await startSignIn(app);

		const res = await callback(
			app,
			{
				error,
				error_description: "Call 0800 EVIL or visit https://evil.example",
				error_uri: "https://evil.example/help",
				state: state ?? "",
			},
			[flowCookie],
		);

		expectSignInError(res, code);
		expect(`${String(res.headers.location)} ${res.text}`).not.toMatch(/evil|0800/i);
		expect(oidc.exchanges).toBe(0);
	});

	it("a provider error on a state this browser did not start is still just failed", async () => {
		const { app } = createTestApp();
		const { state } = await startSignIn(app);

		expectSignInError(await callback(app, { error: "access_denied", state: state ?? "" }, []), "failed");
	});
});

describe("AC4: signing in replaces any session the browser held", () => {
	it("issues a fresh id and ends the old one", async () => {
		const { app, oidc } = createTestApp();
		const first = await signIn(app, oidc, person());

		const second = await signIn(app, oidc, person(), { cookie: first.cookie });

		expect(second.cookie).not.toBe(first.cookie);
		await me(app, first.cookie).expect(401);
	});
});

describe("AC5: the return path cannot leave the site", () => {
	it.each([
		"https://evil.example",
		"//evil.example",
		"/\\evil.example",
		"javascript:alert(1)",
		"JaVaScRiPt:alert(document.cookie)",
		// Browsers strip tabs and line breaks from URLs, which would leave "//evil.example".
		"/\t/evil.example",
		"/\n/evil.example",
		"\\\\evil.example",
		"evil.example",
	])("%j lands on /EducatorHome", async (returnTo) => {
		const { app, oidc } = createTestApp();

		const { res } = await signIn(app, oidc, person(), { returnTo });

		expect(res.headers.location).toBe("/EducatorHome");
	});
});

describe("AC6: there are no local accounts or passwords", () => {
	it("has no register or password login route, even for a signed-in instructor", async () => {
		const { app, oidc } = createTestApp();
		const { cookie } = await signIn(app, oidc, person());

		for (const path of ["/api/auth/register", "/api/auth/login"]) {
			await request(app).post(path).set("Cookie", cookie).send({ email: "a@example.org", password: "x" }).expect(404);
		}
	});

	it("does not depend on a password hashing library", () => {
		const manifest = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as Record<
			string,
			Record<string, string> | undefined
		>;
		const lock = JSON.parse(readFileSync(new URL("../../../../../package-lock.json", import.meta.url), "utf8")) as {
			packages: Record<string, unknown>;
		};

		for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
			expect(Object.keys(manifest[field] ?? {})).not.toEqual(expect.arrayContaining([expect.stringMatching(/argon|bcrypt|scrypt/)]));
		}
		expect(Object.keys(lock.packages).filter((path) => /(^|\/)node_modules\/(argon2|bcrypt)$/.test(path))).toEqual([]);
	});
});

describe("AC7: logout ends the session on the server", () => {
	it("answers 204 and the old cookie no longer works; another session of the same instructor does", async () => {
		const { app, oidc } = createTestApp();
		const who = person();
		const laptop = await signIn(app, oidc, who);
		const phone = await signIn(app, oidc, who);

		await logout(app, laptop.cookie).expect(204);

		await me(app, laptop.cookie).expect(401);
		await me(app, phone.cookie).expect(200);
	});

	it("answers 204 without a session", async () => {
		const { app } = createTestApp();

		await logout(app).expect(204);
	});
});

describe("AC8: two instructors' sessions stay apart", () => {
	it("each cookie returns its own instructor", async () => {
		const { app, oidc } = createTestApp();
		const a = await signIn(app, oidc, person("a"));
		const b = await signIn(app, oidc, person("b"));

		expect((await me(app, a.cookie)).body.user.id).toBe(a.id);
		expect((await me(app, b.cookie)).body.user.id).toBe(b.id);
		expect(a.id).not.toBe(b.id);
	});
});

describe("AC9: the session store is unavailable", () => {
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

	function appOnRedis(url: string) {
		const redis = createRequestRedisConnection(url, "acceptance");
		redis.on("error", () => undefined);
		const app = createApp({
			health: async () => ({ healthy: true, body: { status: "ok", checks: { postgres: "ok", redis: "ok" } } }),
			auth: createAuthService({
				users: createMemoryUserStore(),
				sessions: createRedisSessionStore(redis, { ttlSeconds: 60, keyPrefix: "engageed:acceptance:" }),
				flows: createRedisSignInFlowStore(redis, { keyPrefix: "engageed:acceptance:" }),
				oidc: createFakeOidc(),
				limiter: createRedisRateLimiter(redis),
				limits: DEFAULT_LIMITS,
			}),
			cookie: TEST_COOKIE,
			errors: { log: () => undefined },
		});
		return { app, close: () => redis.disconnect() };
	}

	it.each(servers)("(it %s) sign-in redirects as unavailable and the JSON routes answer 5xx, promptly", async (_label, start) => {
		const server = await start();
		const { app, close } = appOnRedis(server.url);
		try {
			const started = Date.now();
			expectSignInError(await request(app).get("/api/auth/login"), "unavailable");
			expectSignInError(
				await callback(app, { code: "c", state: "s" }, [`engageed_signin=${"B".repeat(43)}`]),
				"unavailable",
			);
			for (const res of [
				await me(app, `engageed_session=${randomBytes(32).toString("base64url")}`),
				await logout(app, `engageed_session=${randomBytes(32).toString("base64url")}`),
			]) {
				expect(res.status).toBe(503);
				expect(errorResponseSchema.safeParse(res.body).success).toBe(true);
			}
			expect(Date.now() - started).toBeLessThan(10_000);
		} finally {
			close();
			await server.close();
		}
	}, 30_000);
});

describe("AC10: logout must be sent as application/json", () => {
	it("refuses a form-encoded logout and keeps the session", async () => {
		const { app, oidc } = createTestApp();
		const { cookie } = await signIn(app, oidc, person());

		await request(app).post("/api/auth/logout").set("Cookie", cookie).type("form").send({ a: "1" }).expect(415);

		await me(app, cookie).expect(200);
		expect(issuedCookie(await me(app, cookie), "engageed_session")).toBe(cookie);
	});
});

describe("AC11: login to callback through the real OpenID Connect client", () => {
	// The other blocks use the fake OidcClient from tests/support, which builds
	// the authorization URL itself. Here the app runs createOpenIdClient (the
	// production client on openid-client) against a provider behind `fetch`,
	// so what reaches the provider and what is checked on the way back is the
	// real thing. The provider plays fair: it remembers each authorization
	// request, redeems a code once and only with the verifier for its
	// challenge, and puts the request's nonce in the ID token.
	const ISSUER = "http://idp.acceptance.test/realms/engageed";
	const AUTHORIZE = `${ISSUER}/protocol/openid-connect/auth`;
	const TOKEN = `${ISSUER}/protocol/openid-connect/token`;
	const CONFIG: OidcConfig = {
		issuer: ISSUER,
		discoveryUrl: ISSUER,
		clientId: "engageed",
		clientSecret: undefined,
		redirectUri: "http://localhost:8080/api/auth/callback",
		scopes: "openid email profile",
		// A plain-HTTP provider off loopback, as OIDC_ALLOW_INSECURE_HTTP=true allows.
		allowHttp: true,
	};
	const METADATA = {
		issuer: ISSUER,
		authorization_endpoint: AUTHORIZE,
		token_endpoint: TOKEN,
		jwks_uri: `${ISSUER}/protocol/openid-connect/certs`,
		response_types_supported: ["code"],
		id_token_signing_alg_values_supported: ["RS256"],
		code_challenge_methods_supported: ["S256"],
	};
	const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	// ID token signatures are verified against this (non-repudiation checks).
	const JWKS = { keys: [{ ...publicKey.export({ format: "jwk" }), alg: "RS256", use: "sig" }] };

	function signedIdToken(claims: Record<string, unknown>): string {
		const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
		const now = Math.floor(Date.now() / 1000);
		const body = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss: ISSUER, aud: "engageed", iat: now, exp: now + 300, ...claims })}`;
		return `${body}.${createSign("RSA-SHA256").update(body).sign(privateKey).toString("base64url")}`;
	}

	const json = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

	type Claims = Record<string, unknown> & { sub: string };

	function provider() {
		const authorized = new Map<string, { challenge: string; nonce: string; claims: Claims }>();
		const idp = {
			/** Throw on every request, as if the provider were down. */
			down: false,
			/** Answer the token endpoint with this instead of redeeming the code. */
			tokenAnswer: undefined as (() => globalThis.Response) | undefined,
			/** Put this nonce in ID tokens instead of the one the request carried. */
			nonce: undefined as string | undefined,
			/** Every code_verifier the token endpoint was sent. */
			verifiers: [] as string[],
			/** The user signs in at the authorization URL the app sent them to; returns the callback query. */
			authorize(location: string, claims: Claims) {
				const url = new URL(location);
				const code = randomBytes(16).toString("hex");
				authorized.set(code, {
					challenge: url.searchParams.get("code_challenge") ?? "",
					nonce: url.searchParams.get("nonce") ?? "",
					claims,
				});
				return { code, state: url.searchParams.get("state") ?? "" };
			},
			fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
				if (idp.down) {
					throw new TypeError("fetch failed");
				}
				const url = new URL(input instanceof Request ? input.url : String(input));
				if (url.href === `${ISSUER}/.well-known/openid-configuration`) {
					return json(METADATA);
				}
				if (url.href === METADATA.jwks_uri) {
					return json(JWKS);
				}
				if (url.href !== TOKEN) {
					throw new TypeError("fetch failed");
				}
				if (idp.tokenAnswer) {
					return idp.tokenAnswer();
				}
				const form = new URLSearchParams(typeof init.body === "string" ? init.body : String(init.body ?? ""));
				const verifier = form.get("code_verifier") ?? "";
				idp.verifiers.push(verifier);
				const code = form.get("code") ?? "";
				const issued = authorized.get(code);
				authorized.delete(code);
				if (
					!issued ||
					form.get("grant_type") !== "authorization_code" ||
					createHash("sha256").update(verifier).digest("base64url") !== issued.challenge
				) {
					return json({ error: "invalid_grant", error_description: "PKCE verification failed" }, 400);
				}
				return json({
					access_token: "at",
					token_type: "Bearer",
					expires_in: 300,
					id_token: signedIdToken({ nonce: idp.nonce ?? issued.nonce, ...issued.claims }),
				});
			}) as typeof fetch,
		};
		return idp;
	}

	function appWithRealClient() {
		const idp = provider();
		const users = createMemoryUserStore();
		const app = createApp({
			health: async () => ({ healthy: true, body: { status: "ok", checks: { postgres: "ok", redis: "ok" } } }),
			auth: createAuthService({
				users,
				sessions: createMemorySessionStore(),
				flows: createMemorySignInFlowStore(),
				oidc: createOpenIdClient(CONFIG, { fetch: idp.fetch }),
				limiter: createMemoryRateLimiter(),
				limits: DEFAULT_LIMITS,
			}),
			cookie: TEST_COOKIE,
			errors: { log: () => undefined },
		});
		return { app, idp, users };
	}

	async function login(app: Express, returnTo = "/EducatorHome/sessions") {
		const res = await request(app).get("/api/auth/login").query({ returnTo });
		return { res, location: String(res.headers.location), flowCookie: issuedCookie(res, FLOW_COOKIE_NAME) };
	}

	const ada = (): Claims => ({ sub: `ada-${randomBytes(4).toString("hex")}`, email: "ada@example.org", name: "Ada Lovelace" });

	it("sends the browser to the authorization endpoint with PKCE S256, state, nonce and response_mode=query, and sets only the flow cookie", async () => {
		const { app } = appWithRealClient();

		const { res, location, flowCookie } = await login(app);

		expect(res.status).toBe(302);
		const url = new URL(location);
		expect(`${url.origin}${url.pathname}`).toBe(AUTHORIZE);
		const params = Object.fromEntries(url.searchParams);
		expect(params).toMatchObject({
			client_id: "engageed",
			redirect_uri: CONFIG.redirectUri,
			response_type: "code",
			response_mode: "query",
			code_challenge_method: "S256",
		});
		expect(params.scope.split(" ")).toContain("openid");
		// A SHA-256 digest in base64url is 43 characters; state and nonce are unguessable and distinct.
		expect(params.code_challenge).toMatch(/^[\w-]{43}$/);
		expect(params.state.length).toBeGreaterThanOrEqual(32);
		expect(params.nonce.length).toBeGreaterThanOrEqual(32);
		expect(new Set([params.state, params.nonce, params.code_challenge]).size).toBe(3);
		// The PKCE verifier and the flow binding stay on the server and in the cookie, never in the URL.
		expect(location).not.toContain("code_verifier");
		expect(flowCookie).toBeDefined();
		expect(location).not.toContain(String(flowCookie).split("=")[1]);

		const flowHeader = setCookies(res).find((value) => value.startsWith(`${FLOW_COOKIE_NAME}=`)) ?? "";
		expect(flowHeader).toMatch(/;\s*HttpOnly/i);
		expect(flowHeader).toMatch(/;\s*SameSite=Lax/i);
		expect(issuedCookies(res).filter((value) => !value.startsWith(`${FLOW_COOKIE_NAME}=`))).toEqual([]);
	});

	it("makes state, nonce and challenge fresh for every sign-in", async () => {
		const { app } = appWithRealClient();

		const [one, two] = [await login(app), await login(app)];

		const pick = (location: string) => {
			const params = new URL(location).searchParams;
			return [params.get("state"), params.get("nonce"), params.get("code_challenge")];
		};
		const [a, b] = [pick(one.location), pick(two.location)];
		a.forEach((value, index) => expect(value).not.toBe(b[index]));
		expect(one.flowCookie).not.toBe(two.flowCookie);
	});

	it("signs the instructor in at returnTo; the verifier sent to the token endpoint is the one the challenge was made from", async () => {
		const { app, idp, users } = appWithRealClient();
		const claims = ada();
		const { location, flowCookie } = await login(app, "/EducatorHome/sessions");

		const res = await callback(app, idp.authorize(location, claims), [flowCookie]);

		expect(res.status).toBe(302);
		expect(res.headers.location).toBe("/EducatorHome/sessions");
		expect(idp.verifiers).toHaveLength(1);
		expect(createHash("sha256").update(idp.verifiers[0]).digest("base64url")).toBe(
			new URL(location).searchParams.get("code_challenge"),
		);
		const cookie = issuedCookie(res, "engageed_session");
		expect(cookie).toBeDefined();
		expect((await me(app, cookie).expect(200)).body.user).toEqual({
			id: users.all()[0].id,
			email: "ada@example.org",
			displayName: "Ada Lovelace",
		});
	});

	it("refuses a code issued for another sign-in (code injection): PKCE fails and nobody is signed in", async () => {
		const { app, idp, users } = appWithRealClient();
		const victim = await login(app);
		const attacker = await login(app);
		const stolen = idp.authorize(attacker.location, { sub: "mallory", email: "mallory@example.org" });
		const { state } = idp.authorize(victim.location, ada());

		expectSignInError(await callback(app, { code: stolen.code, state }, [victim.flowCookie]), "failed", "/EducatorHome/sessions");
		expect(users.all()).toEqual([]);
	});

	it("refuses an ID token carrying another nonce", async () => {
		const { app, idp, users } = appWithRealClient();
		const { location, flowCookie } = await login(app);
		idp.nonce = randomBytes(32).toString("base64url");

		expectSignInError(await callback(app, idp.authorize(location, ada()), [flowCookie]), "failed", "/EducatorHome/sessions");
		expect(users.all()).toEqual([]);
	});

	it("reports failed, without the provider's text, when the token endpoint refuses the code", async () => {
		const { app, idp } = appWithRealClient();
		const { location, flowCookie } = await login(app);
		idp.tokenAnswer = () => json({ error: "invalid_grant", error_description: "Code expired, see https://evil.example" }, 400);

		const res = await callback(app, idp.authorize(location, ada()), [flowCookie]);

		expectSignInError(res, "failed", "/EducatorHome/sessions");
		expect(`${String(res.headers.location)} ${res.text}`).not.toMatch(/invalid_grant|expired|evil/i);
	});

	it.each<[string, Partial<Claims>]>([
		["no email", { email: undefined }],
		["email_verified: false", { email_verified: false }],
		["a malformed email", { email: "not an email" }],
	])("reports email_missing for an ID token with %s", async (_label, change) => {
		const { app, idp, users } = appWithRealClient();
		const { location, flowCookie } = await login(app);

		expectSignInError(await callback(app, idp.authorize(location, { ...ada(), ...change }), [flowCookie]), "email_missing", "/EducatorHome/sessions");
		expect(users.all()).toEqual([]);
	});

	it("reports unavailable when the provider cannot be reached to start a sign-in, and sets no cookie", async () => {
		const { app, idp } = appWithRealClient();
		idp.down = true;

		const { res, flowCookie } = await login(app);

		expectSignInError(res, "unavailable");
		expect(flowCookie).toBeUndefined();
	});

	it("reports unavailable when the token endpoint cannot be reached", async () => {
		const { app, idp } = appWithRealClient();
		const { location, flowCookie } = await login(app);
		const query = idp.authorize(location, ada());
		idp.down = true;

		expectSignInError(await callback(app, query, [flowCookie]), "unavailable", "/EducatorHome/sessions");
	});
});
