import { createHash } from "node:crypto";
import type { Redis } from "ioredis";
import { DependencyUnavailableError } from "./errors";

/** A sign-in that has gone to the identity provider and not come back yet. */
export type SignInFlow = {
	/** Random id also held in the browser's flow cookie: the callback must present it. */
	bindingId: string;
	nonce: string;
	/** PKCE code verifier. */
	verifier: string;
	/** Same-origin path to land on afterwards, already passed through `safeReturnTo`. */
	returnTo: string;
};

export type SignInFlowStore = {
	/** Stores `flow` under `state` for the store's lifetime. */
	save(state: string, flow: SignInFlow): Promise<void>;
	/** Removes and returns the flow for `state`, so each state works once. Undefined if unknown or expired. */
	take(state: string): Promise<SignInFlow | undefined>;
};

/** How long a sign-in may spend at the identity provider: ten minutes. */
export const SIGN_IN_FLOW_TTL_SECONDS = 10 * 60;

/** Longest `state` looked up; ours are 43 characters. */
const STATE_MAX_LENGTH = 256;

/** Valkey holds only the SHA-256 of the state, which travels in URLs and logs. */
export function signInFlowKey(prefix: string, state: string): string {
	return `${prefix}signin:${createHash("sha256").update(state).digest("hex")}`;
}

function parseFlow(value: string | null): SignInFlow | undefined {
	if (value === null) {
		return undefined;
	}
	try {
		const data = JSON.parse(value) as Record<string, unknown>;
		const { bindingId, nonce, verifier, returnTo } = data;
		if (
			typeof bindingId === "string" &&
			typeof nonce === "string" &&
			typeof verifier === "string" &&
			typeof returnTo === "string"
		) {
			return { bindingId, nonce, verifier, returnTo };
		}
	} catch {
		// Fall through: a corrupt entry is no flow.
	}
	return undefined;
}

export type RedisSignInFlowStoreOptions = {
	/** Prefix for every key. Tests pass their own. */
	keyPrefix?: string;
	ttlSeconds?: number;
};

/**
 * Pending sign-ins in Valkey. `take` is a GETDEL, so a replayed or
 * concurrent callback with the same state finds nothing. Every Valkey
 * failure becomes `DependencyUnavailableError`.
 */
export function createRedisSignInFlowStore(
	redis: Redis,
	{ keyPrefix = "engageed:", ttlSeconds = SIGN_IN_FLOW_TTL_SECONDS }: RedisSignInFlowStoreOptions = {},
): SignInFlowStore {
	const unavailable = (error: unknown): never => {
		throw new DependencyUnavailableError("valkey", error);
	};

	return {
		async save(state, flow) {
			const stored = JSON.stringify({
				bindingId: flow.bindingId,
				nonce: flow.nonce,
				verifier: flow.verifier,
				returnTo: flow.returnTo,
			} satisfies SignInFlow);
			const result = await redis
				.set(signInFlowKey(keyPrefix, state), stored, "EX", ttlSeconds, "NX")
				.catch(unavailable);
			if (result !== "OK") {
				throw new Error("sign-in flows: state collision");
			}
		},

		async take(state) {
			if (state.length === 0 || state.length > STATE_MAX_LENGTH) {
				return undefined;
			}
			return parseFlow(await redis.getdel(signInFlowKey(keyPrefix, state)).catch(unavailable));
		},
	};
}
