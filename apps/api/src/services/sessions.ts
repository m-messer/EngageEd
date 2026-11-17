import { createHash, randomBytes } from "node:crypto";
import type { Redis } from "ioredis";
import { DependencyUnavailableError } from "./errors";

/** What the server keeps about a signed-in instructor. */
export type SessionData = {
	userId: string;
};

/** A live session and how long it has left (idle TTL or absolute cap, whichever ends first). */
export type ActiveSession = SessionData & {
	/** Whole seconds, at least 1. The cookie must not outlive this. */
	expiresInSeconds: number;
};

export type SessionStore = {
	/** Starts a session and returns its new, random id: the cookie value. */
	create(data: SessionData): Promise<{ id: string; expiresInSeconds: number }>;
	/**
	 * The session, restarting its idle lifetime but never past its absolute
	 * cap. Undefined if unknown, expired or past the cap (which deletes it).
	 */
	touch(id: string): Promise<ActiveSession | undefined>;
	/** Ends the session. Unknown ids are ignored. */
	destroy(id: string): Promise<void>;
};

export type SessionLifetime = {
	/** Idle lifetime: every touch restarts it. */
	ttlSeconds: number;
	/** Absolute lifetime from sign-in, however active the session is. */
	maxAgeSeconds: number;
};

/**
 * Milliseconds a session created at `createdAt` may live from `now`: the
 * idle TTL, cut short by the absolute cap. Zero or less means it is over.
 */
export function remainingLifetimeMs(createdAt: number, now: number, { ttlSeconds, maxAgeSeconds }: SessionLifetime): number {
	return Math.min(ttlSeconds * 1000, createdAt + maxAgeSeconds * 1000 - now);
}

/** 32 random bytes, base64url without padding: 43 characters. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function newSessionId(): string {
	return randomBytes(32).toString("base64url");
}

/** Whether `value` could be a session id we issued; anything else is not looked up. */
export function isWellFormedSessionId(value: string): boolean {
	return SESSION_ID_PATTERN.test(value);
}

/**
 * The storage key for a session id. Valkey holds only the SHA-256 of the id,
 * so a dump or a replica of Valkey does not contain usable cookie values.
 * The id has 256 bits of entropy, so a plain hash is enough: there is
 * nothing to brute-force.
 */
export function sessionKey(prefix: string, id: string): string {
	return `${prefix}session:${createHash("sha256").update(id).digest("hex")}`;
}

type StoredSession = SessionData & { createdAt: number };

/** Undefined for anything we did not write, including a session without a usable `createdAt`. */
function parseSession(value: string | null): StoredSession | undefined {
	if (value === null) {
		return undefined;
	}
	try {
		const data = JSON.parse(value) as { userId?: unknown; createdAt?: unknown };
		// Sessions from before the absolute cap stored an ISO string.
		const createdAt =
			typeof data.createdAt === "number"
				? data.createdAt
				: typeof data.createdAt === "string"
					? Date.parse(data.createdAt)
					: NaN;
		if (typeof data.userId === "string" && Number.isFinite(createdAt)) {
			return { userId: data.userId, createdAt };
		}
	} catch {
		// Fall through: a corrupt entry is treated as no session.
	}
	return undefined;
}

/** 30 days. Also the default of SESSION_MAX_AGE_SECONDS. */
export const DEFAULT_SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

export type RedisSessionStoreOptions = Omit<SessionLifetime, "maxAgeSeconds"> & {
	/** Defaults to `DEFAULT_SESSION_MAX_AGE_SECONDS`. */
	maxAgeSeconds?: number;
	/** Prefix for every key. Tests pass their own so they do not collide. */
	keyPrefix?: string;
	/** The clock, in ms. Tests pass their own. */
	now?: () => number;
};

/**
 * Sessions in Valkey with a sliding TTL under an absolute cap. Every Valkey
 * failure becomes a `DependencyUnavailableError`, so callers answer 503
 * rather than 500.
 */
export function createRedisSessionStore(
	redis: Redis,
	{
		keyPrefix = "engageed:",
		now = Date.now,
		ttlSeconds,
		maxAgeSeconds = DEFAULT_SESSION_MAX_AGE_SECONDS,
	}: RedisSessionStoreOptions,
): SessionStore {
	const lifetime: SessionLifetime = { ttlSeconds, maxAgeSeconds };
	const unavailable = (error: unknown): never => {
		throw new DependencyUnavailableError("valkey", error);
	};

	return {
		async create(data) {
			const id = newSessionId();
			const createdAt = now();
			const ttlMs = remainingLifetimeMs(createdAt, createdAt, lifetime);
			const stored = JSON.stringify({ userId: data.userId, createdAt } satisfies StoredSession);
			// NX: never overwrite, even on the astronomically unlikely collision.
			const result = await redis.set(sessionKey(keyPrefix, id), stored, "PX", ttlMs, "NX").catch(unavailable);
			if (result !== "OK") {
				throw new Error("sessions: id collision");
			}
			return { id, expiresInSeconds: Math.floor(ttlMs / 1000) };
		},

		async touch(id) {
			if (!isWellFormedSessionId(id)) {
				return undefined;
			}
			const key = sessionKey(keyPrefix, id);
			const session = parseSession(await redis.get(key).catch(unavailable));
			if (!session) {
				return undefined;
			}
			const remaining = remainingLifetimeMs(session.createdAt, now(), lifetime);
			if (remaining < 1000) {
				await redis.del(key).catch(unavailable);
				return undefined;
			}
			// If a logout deleted the key since the GET, PEXPIRE does nothing.
			await redis.pexpire(key, remaining).catch(unavailable);
			return { userId: session.userId, expiresInSeconds: Math.floor(remaining / 1000) };
		},

		async destroy(id) {
			if (!isWellFormedSessionId(id)) {
				return;
			}
			await redis.del(sessionKey(keyPrefix, id)).catch(unavailable);
		},
	};
}
