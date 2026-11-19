import { Router, type Request, type RequestHandler, type Response } from "express";
import { joinSessionRequestSchema, PARTICIPANT_SOCKET_ERRORS, type ParticipantSessionResponse } from "@engageed/shared";
import { baseCookieOptions, readCookie } from "../middleware/auth";
import { ApiError } from "../middleware/errors";
import { parseBody } from "../middleware/validation";
import { rateLimitAddress, retryAfterSeconds } from "../services/auth";
import {
	signParticipantToken,
	verifyParticipantToken,
	type ParticipantClaims,
	type ParticipantTokenOptions,
} from "../services/participant-tokens";
import type { ParticipantStore } from "../services/participants";
import type { RateLimiter } from "../services/rate-limit";

export const PARTICIPANT_COOKIE_NAME = "engageed_participant";
/** With Secure, the __Host- prefix also pins the cookie to this host and Path=/. */
export const SECURE_PARTICIPANT_COOKIE_NAME = "__Host-engageed_participant";

export const NO_LIVE_SESSION = "No live session has that join code.";
export const NOT_JOINED = PARTICIPANT_SOCKET_ERRORS.notJoined;
export const TOO_MANY_JOINS = "Too many attempts to join from this network. Try again in a few minutes.";

type ParticipantCookieOptions = { secure: boolean };

export function participantCookieName({ secure }: ParticipantCookieOptions): string {
	return secure ? SECURE_PARTICIPANT_COOKIE_NAME : PARTICIPANT_COOKIE_NAME;
}

export type ParticipantsRouterOptions = {
	participants: ParticipantStore;
	limiter: RateLimiter;
	/** JOIN_MAX_PER_IP joins per JOIN_WINDOW_SECONDS. */
	limits: { joinMaxPerIp: number; joinWindowSeconds: number };
	participantToken: ParticipantTokenOptions;
	cookie: ParticipantCookieOptions;
	/** Prepended to the limiter's keys. */
	keyPrefix?: string;
};

/** Answers name one participant; no shared cache may keep them. */
const noStore: RequestHandler = (_req, res, next) => {
	res.set("Cache-Control", "no-store");
	next();
};

/**
 * `/api/participants`: students join a live session by its code (`POST /`)
 * and read who they are (`GET /me`) with the participant token in their
 * cookie (ADR-008). Both are in `PUBLIC_API_ROUTES`: nobody signs in.
 */
export function createParticipantsRouter({
	participants,
	limiter,
	limits,
	participantToken,
	cookie,
	keyPrefix = "",
}: ParticipantsRouterOptions): Router {
	const router = Router();
	router.use(noStore);
	const cookieName = participantCookieName(cookie);

	/** The cookie's token, if any (undefined), and its claims if it verifies. */
	function readToken(req: Request): { present: boolean; claims?: ParticipantClaims } {
		const token = readCookie(req, cookieName);
		if (token === undefined) {
			return { present: false };
		}
		return { present: true, claims: verifyParticipantToken(token, participantToken.secret) };
	}

	function setToken(res: Response, claims: ParticipantClaims): void {
		res.cookie(cookieName, signParticipantToken(claims, participantToken), {
			...baseCookieOptions(cookie),
			maxAge: participantToken.ttlSeconds * 1000,
		});
	}

	function notJoined(res: Response): ApiError {
		res.clearCookie(cookieName, baseCookieOptions(cookie));
		return new ApiError(401, NOT_JOINED);
	}

	router.post("/", async (req, res) => {
		const { joinCode, displayName } = parseBody(joinSessionRequestSchema, req);
		const decision = await limiter.attempt(
			[{ key: `${keyPrefix}join:ip:${rateLimitAddress(req.ip)}`, limit: limits.joinMaxPerIp }],
			limits.joinWindowSeconds * 1000,
		);
		if (!decision.allowed) {
			throw new ApiError(429, TOO_MANY_JOINS, { "Retry-After": String(retryAfterSeconds(decision.retryAfterMs)) });
		}
		// A token that does not verify is replaced, not refused.
		const joined = await participants.join(joinCode, displayName, readToken(req).claims);
		if (!joined) {
			throw new ApiError(404, NO_LIVE_SESSION);
		}
		const { participant, session } = joined.body;
		setToken(res, { participantId: participant.id, sessionId: session.sessionId });
		res.status(joined.created ? 201 : 200).json(joined.body satisfies ParticipantSessionResponse);
	});

	router.get("/me", async (req, res) => {
		const token = readToken(req);
		if (!token.present) {
			throw new ApiError(401, NOT_JOINED);
		}
		// Verified before any lookup: a bad token never reaches the database.
		if (!token.claims) {
			throw notJoined(res);
		}
		const current = await participants.current(token.claims);
		if (!current) {
			throw notJoined(res);
		}
		res.status(200).json(current satisfies ParticipantSessionResponse);
	});

	return router;
}
