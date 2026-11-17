import { createHash } from "node:crypto";
import { isIP, isIPv4 } from "node:net";
import type { AuthUser, LoginRequest, RegisterRequest } from "@engageed/shared";
import type { RateLimitConfig } from "../config";
import type { PasswordHasher } from "./passwords";
import type { RateLimiter } from "./rate-limit";
import type { SessionStore } from "./sessions";
import type { UserStore } from "./users";

export { EmailTakenError } from "./users";

/** Unknown email or wrong password: deliberately the same error for both. */
export class InvalidCredentialsError extends Error {
	constructor() {
		super("invalid credentials");
		this.name = "InvalidCredentialsError";
	}
}

/** Too many attempts; the caller may try again after `retryAfterSeconds`. */
export class RateLimitedError extends Error {
	constructor(readonly retryAfterSeconds: number) {
		super("rate limited");
		this.name = "RateLimitedError";
	}
}

export type AuthService = {
	/** Creates an account. Does not start a session. */
	register(input: RegisterRequest, clientIp: string | undefined): Promise<AuthUser>;
	/**
	 * Checks the credentials and starts a new session. A session id the client
	 * already held is ended, so every sign-in issues a fresh id.
	 */
	login(
		input: LoginRequest,
		clientIp: string | undefined,
		previousSessionId?: string,
	): Promise<{ user: AuthUser; sessionId: string; expiresInSeconds: number }>;
	logout(sessionId: string): Promise<void>;
	/**
	 * The instructor a session id belongs to, restarting the session's idle
	 * lifetime (never past its absolute cap), and how long the session has
	 * left. Undefined if the session is unknown, expired or past its cap, or
	 * its user no longer exists (in which case the session is ended).
	 */
	authenticate(sessionId: string): Promise<{ user: AuthUser; expiresInSeconds: number } | undefined>;
};

export type AuthServiceDependencies = {
	users: UserStore;
	sessions: SessionStore;
	limiter: RateLimiter;
	passwords: PasswordHasher;
	limits: RateLimitConfig;
	/** Prefix for the rate-limit counters. Tests pass their own. */
	keyPrefix?: string;
};

/** The one bucket for every client address that is not a valid IP. */
export const INVALID_ADDRESS_BUCKET = "invalid";

/**
 * The address a rate limit counts against. IPv4-mapped IPv6 addresses count
 * as their IPv4 address, and IPv6 addresses by their /64, since one client is
 * usually handed a whole /64 and could otherwise rotate through it. Anything
 * that is not a valid IP (a missing address, or junk a misconfigured proxy
 * passed through from X-Forwarded-For) shares one fixed bucket, so it can
 * neither dodge the limit nor write arbitrary strings into Valkey keys.
 */
export function rateLimitAddress(ip: string | undefined): string {
	if (ip === undefined) {
		return INVALID_ADDRESS_BUCKET;
	}
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
	if (mapped && isIPv4(mapped[1])) {
		return mapped[1];
	}
	// A zone index (fe80::1%eth0) is local to this host: drop it.
	const address = ip.split("%")[0];
	const version = isIP(address);
	if (version === 4) {
		return address;
	}
	if (version !== 6) {
		return INVALID_ADDRESS_BUCKET;
	}
	// Expand "::" to the missing zero groups; a trailing dotted quad is two groups.
	const groups = (part: string) =>
		part === "" ? [] : part.split(":").flatMap((group) => (group.includes(".") ? ["0", "0"] : [group]));
	const [head, tail] = address.split("::");
	const full =
		tail === undefined
			? groups(head)
			: [
					...groups(head),
					...Array<string>(8 - groups(head).length - groups(tail).length).fill("0"),
					...groups(tail),
				];
	return `${full
		.slice(0, 4)
		.map((group) => parseInt(group, 16).toString(16))
		.join(":")}::/64`;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function retryAfterSeconds(ms: number): number {
	return Math.max(1, Math.ceil(ms / 1000));
}

export function createAuthService({
	users,
	sessions,
	limiter,
	passwords,
	limits,
	keyPrefix = "engageed:",
}: AuthServiceDependencies): AuthService {
	const prefix = `${keyPrefix}ratelimit:`;
	// The email is hashed so that Valkey does not hold a list of addresses.
	const loginKeys = (email: string, address: string) => ({
		account: `${prefix}login:account:${sha256(`${email}\n${address}`)}`,
		ip: `${prefix}login:ip:${address}`,
	});

	return {
		async register(input, clientIp) {
			const address = rateLimitAddress(clientIp);
			const decision = await limiter.attempt(
				[{ key: `${prefix}register:ip:${address}`, limit: limits.registerMaxPerIp }],
				limits.registerWindowSeconds * 1000,
			);
			if (!decision.allowed) {
				throw new RateLimitedError(retryAfterSeconds(decision.retryAfterMs));
			}
			const passwordHash = await passwords.hash(input.password);
			// The unique index decides a duplicate, so concurrent sign-ups
			// cannot both succeed; the store throws EmailTakenError.
			return users.create({ email: input.email, displayName: input.displayName, passwordHash });
		},

		async login(input, clientIp, previousSessionId) {
			const keys = loginKeys(input.email, rateLimitAddress(clientIp));
			// Every attempt counts as a failure until it succeeds, so a burst of
			// parallel guesses cannot all slip in under the limit.
			const decision = await limiter.attempt(
				[
					{ key: keys.account, limit: limits.loginMaxFailures },
					{ key: keys.ip, limit: limits.loginMaxFailuresPerIp },
				],
				limits.loginWindowSeconds * 1000,
			);
			if (!decision.allowed) {
				throw new RateLimitedError(retryAfterSeconds(decision.retryAfterMs));
			}

			const account = await users.findCredentialsByEmail(input.email);
			// Verifies against a dummy hash when there is no account, so both
			// failures take as long as each other.
			const matches = await passwords.verify(account?.passwordHash, input.password);
			if (!account || !matches) {
				throw new InvalidCredentialsError();
			}

			await limiter.forgive([keys.account], [keys.ip]);
			if (passwords.needsRehash(account.passwordHash)) {
				// Best effort: the sign-in has succeeded whether or not this is stored.
				await passwords
					.hash(input.password)
					.then((hash) => users.updatePasswordHash(account.id, hash))
					.catch(() => undefined);
			}
			if (previousSessionId !== undefined) {
				await sessions.destroy(previousSessionId);
			}
			const { id: sessionId, expiresInSeconds } = await sessions.create({ userId: account.id });
			return {
				user: { id: account.id, email: account.email, displayName: account.displayName },
				sessionId,
				expiresInSeconds,
			};
		},

		async logout(sessionId) {
			await sessions.destroy(sessionId);
		},

		async authenticate(sessionId) {
			const session = await sessions.touch(sessionId);
			if (!session) {
				return undefined;
			}
			const user = await users.findById(session.userId);
			if (!user) {
				await sessions.destroy(sessionId);
				return undefined;
			}
			return { user, expiresInSeconds: session.expiresInSeconds };
		},
	};
}
