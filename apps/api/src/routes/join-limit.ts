import type { Request } from "express";
import { ApiError } from "../middleware/errors";
import { rateLimitAddress, retryAfterSeconds } from "../services/auth";
import type { RateLimiter } from "../services/rate-limit";

/** JOIN_MAX_PER_IP attempts per JOIN_WINDOW_SECONDS, per address. */
export type JoinLimits = { joinMaxPerIp: number; joinWindowSeconds: number };

/**
 * The join limit's rule, for the public routes a device reaches without
 * signing in by typing a code: counts one attempt from the request's address
 * on the counter `counter`, or throws the 429 `message` with Retry-After when
 * the address has used up its attempts in this window. Call it before the
 * code is looked at, so a refused attempt uses nothing up.
 */
export async function countJoinAttempt(
	req: Request,
	{ limiter, limits, keyPrefix, counter, message }: { limiter: RateLimiter; limits: JoinLimits; keyPrefix: string; counter: string; message: string },
): Promise<void> {
	const decision = await limiter.attempt(
		[{ key: `${keyPrefix}${counter}:ip:${rateLimitAddress(req.ip)}`, limit: limits.joinMaxPerIp }],
		limits.joinWindowSeconds * 1000,
	);
	if (!decision.allowed) {
		throw new ApiError(429, message, { "Retry-After": String(retryAfterSeconds(decision.retryAfterMs)) });
	}
}
