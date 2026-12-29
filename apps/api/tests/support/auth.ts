import { createHash, randomBytes, randomUUID } from "node:crypto";
import request, { type Response } from "supertest";
import type { Express } from "express";
import type { AuthUser } from "@engageed/shared";
import { createApp, type AppDependencies } from "../../src/app";
import { loadConfig, type RateLimitConfig } from "../../src/config";
import { SESSION_COOKIE_NAME, type SessionCookieOptions } from "../../src/middleware/auth";
import { FLOW_COOKIE_NAME } from "../../src/routes/auth";
import { createAuthService, type AuthService } from "../../src/services/auth";
import { DependencyUnavailableError } from "../../src/services/errors";
import type { IdentityClaims, OidcClient } from "../../src/services/oidc";
import type { RateLimiter } from "../../src/services/rate-limit";
import {
	DEFAULT_SESSION_MAX_AGE_SECONDS,
	isWellFormedSessionId,
	newSessionId,
	remainingLifetimeMs,
	type SessionData,
	type SessionLifetime,
	type SessionStore,
} from "../../src/services/sessions";
import type { SignInFlow, SignInFlowStore } from "../../src/services/sign-in-flows";
import { EmailConflictError, type Identity, type UserStore } from "../../src/services/users";

/** The production defaults. */
export const DEFAULT_LIMITS: RateLimitConfig = loadConfig({}).rateLimits;

export const TEST_COOKIE: SessionCookieOptions = { secure: false, maxAgeSeconds: 604_800 };

type StoredUser = AuthUser & { issuer: string; subject: string; updates: number };

/**
 * Users in a Map, unique on (issuer, subject) and on the lower-cased email
 * like the users table.
 */
export function createMemoryUserStore() {
	const byId = new Map<string, StoredUser>();
	const publicUser = ({ id, email, displayName }: StoredUser): AuthUser => ({ id, email, displayName });
	const store: UserStore & { delete(id: string): void; all(): StoredUser[] } = {
		async upsertFromIdentity({ issuer, subject, email, displayName }: Identity) {
			const existing = [...byId.values()].find((user) => user.issuer === issuer && user.subject === subject);
			const taken = [...byId.values()].some(
				(user) => user !== existing && user.email.toLowerCase() === email.toLowerCase(),
			);
			if (taken) {
				throw new EmailConflictError();
			}
			if (existing) {
				Object.assign(existing, { email, displayName, updates: existing.updates + 1 });
				return publicUser(existing);
			}
			const user = { id: randomUUID(), issuer, subject, email, displayName, updates: 0 };
			byId.set(user.id, user);
			return publicUser(user);
		},
		async findById(id) {
			const found = byId.get(id);
			return found && publicUser(found);
		},
		delete: (id) => {
			byId.delete(id);
		},
		all: () => [...byId.values()].map((user) => ({ ...user })),
	};
	return store;
}

/** Pending sign-ins in a Map with the Valkey store's single use and lifetime, on a clock the test controls. */
export function createMemorySignInFlowStore(now: () => number = Date.now, ttlSeconds = 600) {
	const flows = new Map<string, SignInFlow & { expiresAt: number }>();
	const store: SignInFlowStore & { size(): number } = {
		async save(state, flow) {
			flows.set(state, { ...flow, expiresAt: now() + ttlSeconds * 1000 });
		},
		async take(state) {
			const found = flows.get(state);
			flows.delete(state);
			if (!found || found.expiresAt <= now()) {
				return undefined;
			}
			const { expiresAt: _expiresAt, ...flow } = found;
			return flow;
		},
		size: () => [...flows.values()].filter((flow) => flow.expiresAt > now()).length,
	};
	return store;
}

export const TEST_ISSUER = "https://idp.example.test/realms/engageed";
export const TEST_AUTHORIZATION_ENDPOINT = "https://idp.example.test/realms/engageed/protocol/openid-connect/auth";

/** What the fake provider puts in the ID token of a user who signs in there. */
export type FakeIdentity = Partial<IdentityClaims> & { subject: string };

export const ADA: FakeIdentity = { subject: "ada-subject", email: "ada@example.org", name: "Ada Lovelace" };
export const BOB: FakeIdentity = { subject: "bob-subject", email: "bob@example.org", name: "Bob Babbage" };

/**
 * An identity provider in memory, behaving as a real one would: it issues a
 * code for a state it was sent to authorize, and redeems each code once,
 * only with the matching PKCE verifier, returning the nonce it was given.
 * Set `outage` to make it unreachable.
 */
export function createFakeOidc() {
	const pending = new Map<string, { nonce: string; codeChallenge: string }>();
	const codes = new Map<string, { state: string; nonce: string; codeChallenge: string; identity: FakeIdentity }>();
	const fake: OidcClient & {
		/** The user signs in at the provider for `state`; returns the code it redirects back with. */
		authorize(state: string, identity: FakeIdentity): string;
		outage: boolean;
		exchanges: number;
	} = {
		outage: false,
		exchanges: 0,
		async authorizationUrl({ state, nonce, codeChallenge }) {
			if (fake.outage) {
				throw new DependencyUnavailableError("idp", new Error("connect ECONNREFUSED"));
			}
			pending.set(state, { nonce, codeChallenge });
			const url = new URL(TEST_AUTHORIZATION_ENDPOINT);
			url.search = new URLSearchParams({
				response_type: "code",
				response_mode: "query",
				state,
				nonce,
				code_challenge: codeChallenge,
				code_challenge_method: "S256",
			}).toString();
			return url;
		},
		async exchange(callback, { state, nonce, verifier }) {
			fake.exchanges += 1;
			if (fake.outage) {
				throw new DependencyUnavailableError("idp", new Error("connect ECONNREFUSED"));
			}
			const code = callback.get("code") ?? "";
			const issued = codes.get(code);
			codes.delete(code);
			if (!issued) {
				throw new Error("invalid_grant");
			}
			const challenge = createHash("sha256").update(verifier).digest("base64url");
			if (issued.state !== state || issued.codeChallenge !== challenge || issued.nonce !== nonce) {
				throw new Error("invalid_grant");
			}
			return { issuer: TEST_ISSUER, ...issued.identity };
		},
		authorize(state, identity) {
			const request = pending.get(state);
			if (!request) {
				throw new Error(`fake oidc: no authorization request for state ${state}`);
			}
			pending.delete(state);
			const code = randomBytes(16).toString("hex");
			codes.set(code, { state, ...request, identity });
			return code;
		},
	};
	return fake;
}

export type FakeOidc = ReturnType<typeof createFakeOidc>;

export function setCookies(res: Response): string[] {
	const header = res.headers["set-cookie"] as unknown;
	if (Array.isArray(header)) {
		return header as string[];
	}
	return typeof header === "string" ? [header] : [];
}

/** The `name=value` pair of the cookie `name` the response set to a value, if any. */
export function issuedCookie(res: Response, name: string): string | undefined {
	const found = setCookies(res).find((value) => value.startsWith(`${name}=`) && !value.startsWith(`${name}=;`));
	return found?.split(";")[0];
}

/** GET /api/auth/login: the response, the state it sent to the provider and the flow cookie. */
export async function startSignIn(app: Express, returnTo?: string, cookieName = FLOW_COOKIE_NAME) {
	const req = request(app).get("/api/auth/login");
	const res = await (returnTo === undefined ? req : req.query({ returnTo }));
	const location = res.headers.location as string | undefined;
	const state = location?.startsWith(TEST_AUTHORIZATION_ENDPOINT)
		? (new URL(location).searchParams.get("state") ?? undefined)
		: undefined;
	return { res, state, flowCookie: issuedCookie(res, cookieName) };
}

/** GET /api/auth/callback with this query and cookies. */
export function callback(app: Express, query: Record<string, string>, cookies: (string | undefined)[] = []) {
	const req = request(app).get("/api/auth/callback").query(query);
	const header = cookies.filter((cookie) => cookie !== undefined).join("; ");
	return header ? req.set("Cookie", header) : req;
}

export type SignInOptions = {
	returnTo?: string;
	/** A session cookie the browser already holds. */
	cookie?: string;
	sessionCookieName?: string;
	flowCookieName?: string;
};

/**
 * Signs `identity` in the way a browser does: GET /login, the provider
 * issues a code, GET /callback with the flow cookie. Returns the instructor's
 * id, the session cookie (`name=value`) and the callback response.
 */
export async function signIn(app: Express, oidc: FakeOidc, identity: FakeIdentity = ADA, options: SignInOptions = {}) {
	const sessionName = options.sessionCookieName ?? SESSION_COOKIE_NAME;
	const { state, flowCookie } = await startSignIn(app, options.returnTo, options.flowCookieName);
	if (!state || !flowCookie) {
		throw new Error("signIn: GET /api/auth/login did not redirect to the provider");
	}
	const code = oidc.authorize(state, identity);
	const res = await callback(app, { code, state }, [flowCookie, options.cookie]);
	const cookie = issuedCookie(res, sessionName);
	if (!cookie) {
		throw new Error(`signIn: the callback set no session cookie; it redirected to ${String(res.headers.location)}`);
	}
	const me = await request(app).get("/api/auth/me").set("Cookie", cookie);
	return { id: me.body.user.id as string, cookie, res };
}

/**
 * Sessions in a Map with the Valkey store's lifetimes (idle TTL under an
 * absolute cap, both from `remainingLifetimeMs`) on a clock the test controls.
 */
export function createMemorySessionStore(
	now: () => number = Date.now,
	lifetime: SessionLifetime = { ttlSeconds: 604_800, maxAgeSeconds: DEFAULT_SESSION_MAX_AGE_SECONDS },
) {
	const sessions = new Map<string, SessionData & { createdAt: number; expiresAt: number }>();
	const live = (id: string) => {
		const session = sessions.get(id);
		if (session && session.expiresAt <= now()) {
			sessions.delete(id);
			return undefined;
		}
		return session;
	};
	const store: SessionStore & { ids(): string[] } = {
		async create(data) {
			const id = newSessionId();
			const createdAt = now();
			const ttlMs = remainingLifetimeMs(createdAt, createdAt, lifetime);
			sessions.set(id, { userId: data.userId, createdAt, expiresAt: createdAt + ttlMs });
			return { id, expiresInSeconds: Math.floor(ttlMs / 1000) };
		},
		async touch(id) {
			const session = isWellFormedSessionId(id) ? live(id) : undefined;
			if (!session) {
				return undefined;
			}
			const remaining = remainingLifetimeMs(session.createdAt, now(), lifetime);
			if (remaining < 1000) {
				sessions.delete(id);
				return undefined;
			}
			session.expiresAt = now() + remaining;
			return { userId: session.userId, expiresInSeconds: Math.floor(remaining / 1000) };
		},
		async destroy(id) {
			sessions.delete(id);
		},
		ids: () => [...sessions.keys()].filter((id) => live(id)),
	};
	return store;
}

/** The same semantics as the Valkey limiter, on a clock the test controls. */
export function createMemoryRateLimiter(now: () => number = Date.now) {
	const counters = new Map<string, { count: number; expiresAt: number }>();
	const live = (key: string) => {
		const counter = counters.get(key);
		if (counter && counter.expiresAt <= now()) {
			counters.delete(key);
			return undefined;
		}
		return counter;
	};
	const limiter: RateLimiter & { count(key: string): number; keys(): string[] } = {
		async attempt(rules, windowMs) {
			let wait = 0;
			for (const rule of rules) {
				const counter = live(rule.key);
				if (counter && counter.count >= rule.limit) {
					wait = Math.max(wait, counter.expiresAt - now());
				}
			}
			if (wait > 0) {
				return { allowed: false, retryAfterMs: wait };
			}
			for (const rule of rules) {
				const counter = live(rule.key);
				if (counter) {
					counter.count += 1;
				} else {
					counters.set(rule.key, { count: 1, expiresAt: now() + windowMs });
				}
			}
			return { allowed: true };
		},
		async forgive(reset, refund) {
			for (const key of reset) {
				counters.delete(key);
			}
			for (const key of refund) {
				const counter = live(key);
				if (counter && --counter.count <= 0) {
					counters.delete(key);
				}
			}
		},
		count: (key) => live(key)?.count ?? 0,
		keys: () => [...counters.keys()].filter((key) => live(key)),
	};
	return limiter;
}

export type TestAppOptions = Partial<Omit<AppDependencies, "auth">> & {
	limits?: Partial<RateLimitConfig>;
	users?: UserStore;
	sessions?: SessionStore;
	flows?: SignInFlowStore;
	limiter?: RateLimiter;
	auth?: AuthService;
};

/** The real app and auth service over in-memory stores and a fake identity provider. */
export function createTestApp(options: TestAppOptions = {}) {
	const users = createMemoryUserStore();
	const sessions = createMemorySessionStore();
	const flows = createMemorySignInFlowStore();
	const limiter = createMemoryRateLimiter();
	const oidc = createFakeOidc();
	const auth =
		options.auth ??
		createAuthService({
			users: options.users ?? users,
			sessions: options.sessions ?? sessions,
			flows: options.flows ?? flows,
			oidc,
			limiter: options.limiter ?? limiter,
			limits: { ...DEFAULT_LIMITS, ...options.limits },
		});
	const app = createApp({
		health:
			options.health ??
			(async () => ({ healthy: true, body: { status: "ok", checks: { postgres: "ok", redis: "ok" } } })),
		auth,
		cookie: options.cookie ?? TEST_COOKIE,
		routers: options.routers,
		trustProxy: options.trustProxy,
		pluginHost: options.pluginHost,
		installedPlugins: options.installedPlugins,
		errors: options.errors ?? { log: () => undefined },
	});
	return { app, auth, users, sessions, flows, limiter, oidc };
}

/** An auth service for tests that never touch /api/auth. */
export const unusedAuth: AuthService = {
	// Every /api route except the public ones signs in first; nobody is signed in here.
	authenticate: () => Promise.resolve(undefined),
	startSignIn: () => Promise.reject(new Error("unused")),
	completeSignIn: () => Promise.reject(new Error("unused")),
	logout: () => Promise.reject(new Error("unused")),
};
