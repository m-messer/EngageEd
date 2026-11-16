import { randomUUID } from "node:crypto";
import type { AuthUser } from "@engageed/shared";
import { createApp, type AppDependencies } from "../../src/app";
import type { RateLimitConfig } from "../../src/config";
import type { SessionCookieOptions } from "../../src/middleware/auth";
import { createAuthService, type AuthService } from "../../src/services/auth";
import { createPasswordHasher, type PasswordHasher } from "../../src/services/passwords";
import type { RateLimiter } from "../../src/services/rate-limit";
import {
	isWellFormedSessionId,
	newSessionId,
	type SessionData,
	type SessionStore,
} from "../../src/services/sessions";
import { EmailTakenError, type UserCredentials, type UserStore } from "../../src/services/users";

/** Real argon2id at the cheapest settings, so tests hash for real but fast. */
export const fastPasswords = (): PasswordHasher =>
	createPasswordHasher({ memoryCost: 1024, timeCost: 1, parallelism: 1 });

export const DEFAULT_LIMITS: RateLimitConfig = {
	loginMaxFailures: 5,
	loginMaxFailuresPerIp: 50,
	loginWindowSeconds: 900,
	registerMaxPerIp: 20,
	registerWindowSeconds: 3600,
};

export const TEST_COOKIE: SessionCookieOptions = { secure: false, maxAgeSeconds: 604_800 };

/** Users in a Map, unique on the lower-cased email like users_email_lower_unique. */
export function createMemoryUserStore() {
	const byId = new Map<string, UserCredentials>();
	const store: UserStore & { delete(id: string): void; all(): UserCredentials[] } = {
		async create({ email, displayName, passwordHash }) {
			const taken = [...byId.values()].some((user) => user.email.toLowerCase() === email.toLowerCase());
			if (taken) {
				throw new EmailTakenError();
			}
			const user = { id: randomUUID(), email, displayName, passwordHash };
			byId.set(user.id, user);
			return { id: user.id, email, displayName };
		},
		async findCredentialsByEmail(email) {
			const found = [...byId.values()].find((user) => user.email.toLowerCase() === email.toLowerCase());
			return found && { ...found };
		},
		async findById(id): Promise<AuthUser | undefined> {
			const found = byId.get(id);
			return found && { id: found.id, email: found.email, displayName: found.displayName };
		},
		delete: (id) => void byId.delete(id),
		all: () => [...byId.values()],
	};
	return store;
}

/** Sessions in a Map. TTLs are not modelled; the Valkey store's tests cover them. */
export function createMemorySessionStore() {
	const sessions = new Map<string, SessionData>();
	const store: SessionStore & { ids(): string[] } = {
		async create(data) {
			const id = newSessionId();
			sessions.set(id, { ...data });
			return id;
		},
		async touch(id) {
			return isWellFormedSessionId(id) ? sessions.get(id) : undefined;
		},
		async destroy(id) {
			sessions.delete(id);
		},
		ids: () => [...sessions.keys()],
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
	limiter?: RateLimiter;
	passwords?: PasswordHasher;
	auth?: AuthService;
};

/** The real app and auth service over in-memory stores. */
export function createTestApp(options: TestAppOptions = {}) {
	const users = createMemoryUserStore();
	const sessions = createMemorySessionStore();
	const limiter = createMemoryRateLimiter();
	const auth =
		options.auth ??
		createAuthService({
			users: options.users ?? users,
			sessions: options.sessions ?? sessions,
			limiter: options.limiter ?? limiter,
			passwords: options.passwords ?? fastPasswords(),
			limits: { ...DEFAULT_LIMITS, ...options.limits },
		});
	const app = createApp({
		health:
			options.health ??
			(async () => ({ healthy: true, body: { status: "ok", checks: { postgres: "ok", redis: "ok" } } })),
		auth,
		cookie: options.cookie ?? TEST_COOKIE,
		trustProxy: options.trustProxy,
		errors: options.errors ?? { log: () => undefined },
	});
	return { app, auth, users, sessions, limiter };
}

/** An auth service for tests that never touch /api/auth. */
export const unusedAuth: AuthService = {
	register: () => Promise.reject(new Error("unused")),
	login: () => Promise.reject(new Error("unused")),
	logout: () => Promise.reject(new Error("unused")),
	authenticate: () => Promise.reject(new Error("unused")),
};
