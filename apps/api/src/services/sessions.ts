import { createHash, randomBytes } from "node:crypto";
import type { Redis } from "ioredis";
import { DependencyUnavailableError } from "./errors";

/** What the server keeps about a signed-in instructor. */
export type SessionData = {
	userId: string;
};

export type SessionStore = {
	/** Starts a session and returns its new, random id: the cookie value. */
	create(data: SessionData): Promise<string>;
	/** The session's data, restarting its idle lifetime; undefined if unknown or expired. */
	touch(id: string): Promise<SessionData | undefined>;
	/** Ends the session. Unknown ids are ignored. */
	destroy(id: string): Promise<void>;
};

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

function parseSession(value: string | null): SessionData | undefined {
	if (value === null) {
		return undefined;
	}
	try {
		const data: unknown = JSON.parse(value);
		if (typeof data === "object" && data !== null && typeof (data as SessionData).userId === "string") {
			return { userId: (data as SessionData).userId };
		}
	} catch {
		// Fall through: a corrupt entry is treated as no session.
	}
	return undefined;
}

export type RedisSessionStoreOptions = {
	/** Idle lifetime in seconds; every `touch` restarts it. */
	ttlSeconds: number;
	/** Prefix for every key. Tests pass their own so they do not collide. */
	keyPrefix?: string;
};

/**
 * Sessions in Valkey with a sliding TTL. Every Valkey failure becomes a
 * `DependencyUnavailableError`, so callers answer 503 rather than 500.
 */
export function createRedisSessionStore(
	redis: Redis,
	{ ttlSeconds, keyPrefix = "engageed:" }: RedisSessionStoreOptions,
): SessionStore {
	const unavailable = (error: unknown): never => {
		throw new DependencyUnavailableError("valkey", error);
	};

	return {
		async create(data) {
			const id = newSessionId();
			const stored = JSON.stringify({ userId: data.userId, createdAt: new Date().toISOString() });
			// NX: never overwrite, even on the astronomically unlikely collision.
			const result = await redis
				.set(sessionKey(keyPrefix, id), stored, "EX", ttlSeconds, "NX")
				.catch(unavailable);
			if (result !== "OK") {
				throw new Error("sessions: id collision");
			}
			return id;
		},

		async touch(id) {
			if (!isWellFormedSessionId(id)) {
				return undefined;
			}
			const value = await redis.getex(sessionKey(keyPrefix, id), "EX", ttlSeconds).catch(unavailable);
			return parseSession(value);
		},

		async destroy(id) {
			if (!isWellFormedSessionId(id)) {
				return;
			}
			await redis.del(sessionKey(keyPrefix, id)).catch(unavailable);
		},
	};
}
