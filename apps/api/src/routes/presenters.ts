import { Router, type Request, type RequestHandler, type Response } from "express";
import {
	INVALID_PRESENTER_CODE,
	pairPresenterRequestSchema,
	PRESENTER_SOCKET_ERRORS,
	type PresenterScreenResponse,
} from "@engageed/shared";
import { baseCookieOptions, readCookie } from "../middleware/auth";
import { ApiError } from "../middleware/errors";
import { parseBody } from "../middleware/validation";
import { signPresenterToken, verifyPresenterToken, type PresenterTokenOptions } from "../services/presenter-tokens";
import type { PresenterScreenService } from "../services/presenter-screen";
import type { PresenterStore } from "../services/presenters";
import type { RateLimiter } from "../services/rate-limit";
import { countJoinAttempt, type JoinLimits } from "./join-limit";

export const PRESENTER_COOKIE_NAME = "engageed_presenter";
/** With Secure, the __Host- prefix also pins the cookie to this host and Path=/. */
export const SECURE_PRESENTER_COOKIE_NAME = "__Host-engageed_presenter";

export const NOT_PAIRED = PRESENTER_SOCKET_ERRORS.notPaired;
export const TOO_MANY_PAIRINGS = "Too many attempts to pair a projector from this network. Try again in a few minutes.";

type PresenterCookieOptions = { secure: boolean };

/** What the router tells Socket.IO (realtime.ts). */
export type PresenterEvents = {
	/**
	 * Tells the sockets of these paired projectors' rows that they are
	 * disconnected, on every replica, then drops them (ADR-017). Never throws.
	 */
	presentersDisconnected(presenterIds: string[]): void;
};

export function presenterCookieName({ secure }: PresenterCookieOptions): string {
	return secure ? SECURE_PRESENTER_COOKIE_NAME : PRESENTER_COOKIE_NAME;
}

export type PresentersRouterOptions = {
	presenters: PresenterStore;
	/** What a projector shows, read with the paired projector's scope. */
	screens: PresenterScreenService;
	limiter: RateLimiter;
	/** The join limit: JOIN_MAX_PER_IP joins and pairings together per JOIN_WINDOW_SECONDS, per address, on the join route's counter. */
	limits: JoinLimits;
	/** PARTICIPANT_TOKEN_SECRET, from which the presenter key is derived, and PARTICIPANT_TOKEN_TTL_SECONDS. */
	participantToken: PresenterTokenOptions;
	cookie: PresenterCookieOptions;
	/** Prepended to the limiter's keys; the participants router's, so the two share a counter. */
	keyPrefix?: string;
	/** Drops the sockets of the row a device replaces when it pairs again. */
	events?: PresenterEvents;
};

/** A projector's screen and its pairing are one device's; no shared cache may keep them. */
const noStore: RequestHandler = (_req, res, next) => {
	res.set("Cache-Control", "no-store");
	next();
};

/**
 * `/api/presenters`: a device that is not signed in pairs with a live
 * session by a single-use code (`POST /`) and then reads that session's
 * screen (`GET /me/screen`) with the presenter token in its cookie
 * (ADR-017). Both are in `PUBLIC_API_ROUTES`: nobody signs in.
 */
export function createPresentersRouter({
	presenters,
	screens,
	limiter,
	limits,
	participantToken,
	cookie,
	keyPrefix = "",
	events,
}: PresentersRouterOptions): Router {
	const router = Router();
	router.use(noStore);
	const cookieName = presenterCookieName(cookie);

	function notPaired(req: Request, res: Response): ApiError {
		if (readCookie(req, cookieName) !== undefined) {
			res.clearCookie(cookieName, baseCookieOptions(cookie));
		}
		return new ApiError(401, NOT_PAIRED);
	}

	router.post("/", async (req, res) => {
		const { code } = parseBody(pairPresenterRequestSchema, req);
		// Every attempt counts, before the code is looked at, so a refused one uses no code up.
		await countJoinAttempt(req, { limiter, limits, keyPrefix, message: TOO_MANY_PAIRINGS });
		// A device already paired replaces its old row, of whichever session, rather than adding to the count.
		const token = readCookie(req, cookieName);
		const replacing = token === undefined ? undefined : verifyPresenterToken(token, participantToken.secret);
		const claims = await presenters.pair(code, replacing);
		if (claims === undefined) {
			throw new ApiError(400, INVALID_PRESENTER_CODE);
		}
		res.cookie(cookieName, signPresenterToken(claims, participantToken), {
			...baseCookieOptions(cookie),
			maxAge: participantToken.ttlSeconds * 1000,
		});
		res.status(204).end();
		// Once the old row is revoked and the device answered, as a disconnect
		// does: a projector tab still open on that row stops getting pushes.
		if (replacing !== undefined) {
			events?.presentersDisconnected([replacing.presenterId]);
		}
	});

	router.get("/me/screen", async (req, res) => {
		const token = readCookie(req, cookieName);
		// Verified before any lookup: a bad token never reaches the database.
		const claims = token === undefined ? undefined : verifyPresenterToken(token, participantToken.secret);
		if (claims === undefined) {
			throw notPaired(req, res);
		}
		const screen = await screens.screen(claims.sessionId, { presenterId: claims.presenterId });
		if (screen === undefined) {
			throw notPaired(req, res);
		}
		res.status(200).json({ screen } satisfies PresenterScreenResponse);
	});

	return router;
}
