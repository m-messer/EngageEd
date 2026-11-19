import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP, isIPv4 } from "node:net";
import {
	DISPLAY_NAME_MAX_LENGTH,
	displayNameSchema,
	emailSchema,
	safeReturnTo,
	type AuthUser,
	type SignInError,
} from "@engageed/shared";
import type { RateLimitConfig } from "../config";
import { DependencyUnavailableError } from "./errors";
import type { OidcClient } from "./oidc";
import type { RateLimiter } from "./rate-limit";
import type { SessionStore } from "./sessions";
import type { SignInFlowStore } from "./sign-in-flows";
import { EmailConflictError, type UserStore } from "./users";

/** Too many attempts; the caller may try again after `retryAfterSeconds`. */
export class RateLimitedError extends Error {
	constructor(readonly retryAfterSeconds: number) {
		super("rate limited");
		this.name = "RateLimitedError";
	}
}

/**
 * A single sign-on attempt failed. `code` is what the browser is told;
 * `cause`, when set, is worth logging (an outage, or a provider or token
 * problem that suggests misconfiguration). Expected failures such as a
 * replayed state or a cancelled sign-in carry no cause. `returnTo` is the
 * return path of the sign-in, set once its flow has been found and shown to
 * belong to this browser, so the instructor can try again from where they were.
 */
export class SignInFailedError extends Error {
	readonly cause: unknown;

	constructor(
		readonly code: SignInError,
		cause?: unknown,
		readonly returnTo?: string,
	) {
		super(`sign-in failed: ${code}`);
		this.name = "SignInFailedError";
		this.cause = cause;
	}
}

/** Where to send the browser, and the binding id to put in its flow cookie. */
export type SignInStart = { redirectTo: URL; bindingId: string };

export type SignInResult = {
	user: AuthUser;
	sessionId: string;
	expiresInSeconds: number;
	/** The same-origin path the sign-in was started with. */
	returnTo: string;
};

export type AuthService = {
	/**
	 * Begins a sign-in: makes state, nonce and a PKCE verifier, stores them
	 * with `returnTo` (made safe with `safeReturnTo`) and returns the
	 * provider's authorization URL. Throws `RateLimitedError` past the
	 * per-IP limit and `DependencyUnavailableError` if Valkey or the
	 * provider is down.
	 */
	startSignIn(returnTo: unknown, clientIp: string | undefined): Promise<SignInStart>;
	/**
	 * Finishes a sign-in from the provider's redirect: consumes the state
	 * (once only), checks the browser's binding id, exchanges the code,
	 * creates or refreshes the instructor and starts a new session, ending
	 * `previousSessionId` if the browser held one. Every failure is a
	 * `SignInFailedError`.
	 */
	completeSignIn(
		callback: URLSearchParams,
		bindingId: string | undefined,
		previousSessionId?: string,
	): Promise<SignInResult>;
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
	flows: SignInFlowStore;
	oidc: OidcClient;
	limiter: RateLimiter;
	limits: RateLimitConfig;
	/** Prefix for the rate-limit counters. Tests pass their own. */
	keyPrefix?: string;
	/**
	 * Told the id of every session this service ends (logout, a new sign-in
	 * over an old session, a user that no longer exists), after the store has
	 * deleted it, so whatever holds that session open (Socket.IO) can drop it.
	 * It must not throw.
	 */
	onSessionEnded?: (sessionId: string) => void;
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

const random = () => randomBytes(32).toString("base64url");

/** A Retry-After value: whole seconds, at least 1. */
export function retryAfterSeconds(ms: number): number {
	return Math.max(1, Math.ceil(ms / 1000));
}

/** Constant-time comparison of two strings of any length. */
function sameSecret(a: string, b: string): boolean {
	const digest = (value: string) => createHash("sha256").update(value).digest();
	return timingSafeEqual(digest(a), digest(b));
}

/** The longest prefix of `value`, whole code points only, at most `max` UTF-16 units long. */
function truncate(value: string, max: number): string {
	let result = "";
	for (const character of value) {
		if (result.length + character.length > max) {
			break;
		}
		result += character;
	}
	return result;
}

/**
 * The display name for an instructor: the `name` claim if it makes a valid
 * one (cut to the maximum length), otherwise the local part of their email.
 */
export function displayNameFromClaims(name: unknown, email: string): string {
	if (typeof name === "string") {
		const parsed = displayNameSchema.safeParse(truncate(name.trim(), DISPLAY_NAME_MAX_LENGTH));
		if (parsed.success) {
			return parsed.data;
		}
	}
	return truncate(email.slice(0, email.lastIndexOf("@")), DISPLAY_NAME_MAX_LENGTH);
}

/** The `error` values of an authorization response (RFC 6749, 4.1.2.1) that mean the provider is struggling. */
const PROVIDER_TROUBLE = new Set(["server_error", "temporarily_unavailable"]);

/** Matches the length check on `users.oidc_subject`. */
const SUBJECT_MAX_LENGTH = 255;

export function createAuthService({
	users,
	sessions,
	flows,
	oidc,
	limiter,
	limits,
	keyPrefix = "engageed:",
	onSessionEnded = () => undefined,
}: AuthServiceDependencies): AuthService {
	const prefix = `${keyPrefix}ratelimit:`;

	/** Deletes the session, then says so; an outage throws before anyone is told. */
	async function endSession(sessionId: string): Promise<void> {
		await sessions.destroy(sessionId);
		onSessionEnded(sessionId);
	}

	/** Runs `step`, turning an outage into `unavailable` and anything else into `failed`. */
	async function guarded<T>(step: () => Promise<T>): Promise<T> {
		try {
			return await step();
		} catch (error) {
			if (error instanceof SignInFailedError) {
				throw error;
			}
			throw new SignInFailedError(error instanceof DependencyUnavailableError ? "unavailable" : "failed", error);
		}
	}

	return {
		async startSignIn(returnTo, clientIp) {
			const decision = await limiter.attempt(
				[{ key: `${prefix}signin:ip:${rateLimitAddress(clientIp)}`, limit: limits.signInMaxPerIp }],
				limits.signInWindowSeconds * 1000,
			);
			if (!decision.allowed) {
				throw new RateLimitedError(retryAfterSeconds(decision.retryAfterMs));
			}
			const state = random();
			const nonce = random();
			const verifier = random();
			const bindingId = random();
			const codeChallenge = createHash("sha256").update(verifier).digest("base64url");
			// Ask the provider first, so an outage there leaves nothing in Valkey.
			const redirectTo = await oidc.authorizationUrl({ state, nonce, codeChallenge });
			await flows.save(state, { bindingId, nonce, verifier, returnTo: safeReturnTo(returnTo) });
			return { redirectTo, bindingId };
		},

		async completeSignIn(callback, bindingId, previousSessionId) {
			const state = callback.get("state");
			if (!state) {
				throw new SignInFailedError("failed");
			}
			const flow = await guarded(() => flows.take(state));
			// Unknown, expired or already used state, or a callback this browser
			// did not start (login CSRF): nothing to say beyond "failed".
			if (!flow || bindingId === undefined || !sameSecret(bindingId, flow.bindingId)) {
				throw new SignInFailedError("failed");
			}
			try {
				const error = callback.get("error");
				if (error !== null) {
					// The provider's error text is never passed on.
					throw new SignInFailedError(
						error === "access_denied" ? "cancelled" : PROVIDER_TROUBLE.has(error) ? "unavailable" : "failed",
					);
				}

				const claims = await guarded(() =>
					oidc.exchange(callback, { state, nonce: flow.nonce, verifier: flow.verifier }),
				);
				if (claims.subject.length === 0 || claims.subject.length > SUBJECT_MAX_LENGTH) {
					throw new SignInFailedError("failed", new Error("oidc: subject claim out of range"));
				}
				// An absent email_verified is accepted: Entra ID never sends it.
				const email = emailSchema.safeParse(claims.email);
				if (!email.success || claims.emailVerified === false) {
					throw new SignInFailedError("email_missing");
				}

				const user = await guarded(async () => {
					try {
						return await users.upsertFromIdentity({
							issuer: claims.issuer,
							subject: claims.subject,
							email: email.data,
							displayName: displayNameFromClaims(claims.name, email.data),
						});
					} catch (failure) {
						if (failure instanceof EmailConflictError) {
							throw new SignInFailedError("email_conflict");
						}
						throw failure;
					}
				});
				const { id: sessionId, expiresInSeconds } = await guarded(async () => {
					if (previousSessionId !== undefined) {
						await endSession(previousSessionId);
					}
					return sessions.create({ userId: user.id });
				});
				return { user, sessionId, expiresInSeconds, returnTo: flow.returnTo };
			} catch (failure) {
				if (failure instanceof SignInFailedError) {
					throw new SignInFailedError(failure.code, failure.cause, flow.returnTo);
				}
				throw failure;
			}
		},

		async logout(sessionId) {
			await endSession(sessionId);
		},

		async authenticate(sessionId) {
			const session = await sessions.touch(sessionId);
			if (!session) {
				return undefined;
			}
			const user = await users.findById(session.userId);
			if (!user) {
				await endSession(sessionId);
				return undefined;
			}
			return { user, expiresInSeconds: session.expiresInSeconds };
		},
	};
}
