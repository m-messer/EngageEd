import type { Redis } from "ioredis";
import { DependencyUnavailableError } from "./errors";

/** One counter and how many attempts it allows per window. */
export type RateLimitRule = {
	key: string;
	limit: number;
};

export type RateLimitDecision = { allowed: true } | { allowed: false; retryAfterMs: number };

/**
 * Fixed-window counters shared by every API replica. Failures of the store
 * reject with `DependencyUnavailableError`: the limiter fails closed.
 */
export type RateLimiter = {
	/**
	 * Atomically: if any rule's counter has reached its limit, refuses without
	 * counting, with the time until the longest such window ends; otherwise
	 * adds one to every counter, starting a window of `windowMs` for any that
	 * had none.
	 */
	attempt(rules: RateLimitRule[], windowMs: number): Promise<RateLimitDecision>;
	/** Deletes the `reset` counters and takes one back off the `refund` counters. */
	forgive(reset: string[], refund: string[]): Promise<void>;
};

// KEYS: the counters. ARGV[1]: the window in ms; ARGV[1 + i]: the limit for KEYS[i].
// Returns 0 when the attempt was counted, else the ms until the caller may retry.
const ATTEMPT_SCRIPT = `
local window = tonumber(ARGV[1])
local wait = 0
for i, key in ipairs(KEYS) do
	local count = tonumber(redis.call("GET", key) or "0")
	if count >= tonumber(ARGV[i + 1]) then
		local ttl = redis.call("PTTL", key)
		if ttl < 0 then
			redis.call("PEXPIRE", key, window)
			ttl = window
		end
		if ttl > wait then wait = ttl end
	end
end
if wait > 0 then return wait end
for _, key in ipairs(KEYS) do
	if redis.call("INCR", key) == 1 then
		redis.call("PEXPIRE", key, window)
	end
end
return 0
`;

// KEYS: the counters to delete, then the counters to decrement.
// ARGV[1]: how many of KEYS are to be deleted.
const FORGIVE_SCRIPT = `
local resets = tonumber(ARGV[1])
for i, key in ipairs(KEYS) do
	if i <= resets then
		redis.call("DEL", key)
	elseif redis.call("DECR", key) <= 0 then
		redis.call("DEL", key)
	end
end
return 0
`;

type RateLimitCommands = {
	engageedRateLimitAttempt(numberOfKeys: number, ...args: (string | number)[]): Promise<number>;
	engageedRateLimitForgive(numberOfKeys: number, ...args: (string | number)[]): Promise<number>;
};

export function createRedisRateLimiter(redis: Redis): RateLimiter {
	// Defining a command twice on one client is harmless; it is keyed by name.
	redis.defineCommand("engageedRateLimitAttempt", { lua: ATTEMPT_SCRIPT });
	redis.defineCommand("engageedRateLimitForgive", { lua: FORGIVE_SCRIPT });
	const commands = redis as Redis & RateLimitCommands;
	const unavailable = (error: unknown): never => {
		throw new DependencyUnavailableError("valkey", error);
	};

	return {
		async attempt(rules, windowMs) {
			if (rules.length === 0) {
				return { allowed: true };
			}
			const wait = await commands
				.engageedRateLimitAttempt(
					rules.length,
					...rules.map((rule) => rule.key),
					windowMs,
					...rules.map((rule) => rule.limit),
				)
				.catch(unavailable);
			return wait > 0 ? { allowed: false, retryAfterMs: wait } : { allowed: true };
		},

		async forgive(reset, refund) {
			if (reset.length + refund.length === 0) {
				return;
			}
			await commands
				.engageedRateLimitForgive(reset.length + refund.length, ...reset, ...refund, reset.length)
				.catch(unavailable);
		},
	};
}
