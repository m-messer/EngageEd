import { Router, type CookieOptions, type Request, type Response } from "express";
import { DEFAULT_RETURN_TO, safeReturnTo, type AuthUserResponse, type SignInError } from "@engageed/shared";
import {
	clearSessionCookie,
	instructorHandler,
	readCookie,
	readSessionId,
	setSessionCookie,
	type SessionCookieOptions,
} from "../middleware/auth";
import { createOutageLog, describeErrorForLog, type OutageLog } from "../middleware/errors";
import { RateLimitedError, SignInFailedError, type AuthService } from "../services/auth";
import { DependencyUnavailableError } from "../services/errors";
import { SIGN_IN_FLOW_TTL_SECONDS } from "../services/sign-in-flows";

/**
 * The cookie that ties a pending sign-in to the browser that started it, so a
 * callback URL planted in someone else's browser (login CSRF) fails.
 */
export const FLOW_COOKIE_NAME = "engageed_signin";
/** With Secure, the __Host- prefix also pins the cookie to this host and Path=/. */
export const SECURE_FLOW_COOKIE_NAME = "__Host-engageed_signin";

function flowCookieName({ secure }: SessionCookieOptions): string {
	return secure ? SECURE_FLOW_COOKIE_NAME : FLOW_COOKIE_NAME;
}

function flowCookieOptions({ secure }: SessionCookieOptions): CookieOptions {
	// Lax: sent on the top-level GET back from the provider (response_mode=query).
	return { httpOnly: true, sameSite: "lax", path: "/", secure };
}

/**
 * Where a failed sign-in lands: the web app shows the shared message for
 * `code`, and offers to try again towards `returnTo` when it is given and is
 * not the default.
 */
export function signInErrorLocation(code: SignInError, returnTo?: string): string {
	const path = returnTo === undefined ? DEFAULT_RETURN_TO : safeReturnTo(returnTo);
	const query = new URLSearchParams({ signInError: code });
	if (path !== DEFAULT_RETURN_TO) {
		query.set("returnTo", path);
	}
	return `/?${query.toString()}`;
}

/** The query string exactly as the browser sent it. */
function rawQuery(req: Request): URLSearchParams {
	const index = req.originalUrl.indexOf("?");
	return new URLSearchParams(index === -1 ? "" : req.originalUrl.slice(index + 1));
}

export type AuthRouterOptions = {
	auth: AuthService;
	cookie: SessionCookieOptions;
	/**
	 * Receives a scrubbed line for sign-in failures worth an operator's
	 * attention (provider or token errors). Never sent to the client.
	 */
	log?: (message: string) => void;
	/** Outages (Valkey, Postgres, the provider) go here instead, throttled per dependency. */
	outageLog?: OutageLog;
};

/**
 * `/api/auth`: single sign-on (login and callback), logout and me. See
 * @engageed/shared's auth.ts. `createApp` mounts it behind the `/api` JSON
 * Content-Type check and the `/api` guard, which leaves login, callback and
 * logout public and signs every other route in, including /me.
 *
 * login and callback are browser navigations, not API calls, so they answer
 * with redirects, never a JSON error body: a failed sign-in lands on
 * `/?signInError=<code>` (plus `&returnTo=<path>` once the callback has
 * matched the sign-in it finishes), and too many sign-in starts on
 * `/?signInError=rate_limited` with Retry-After.
 */
export function createAuthRouter({
	auth,
	cookie,
	log = (message) => console.error(message),
	outageLog = createOutageLog({ log }),
}: AuthRouterOptions): Router {
	const router = Router();

	// Answers carry who is signed in; no cache may keep them.
	router.use((_req, res, next) => {
		res.set("Cache-Control", "no-store");
		next();
	});

	function failSignIn(res: Response, code: SignInError, cause: unknown, returnTo?: string): void {
		if (cause instanceof DependencyUnavailableError) {
			outageLog(cause, `sign-in failed (${code})`);
		} else if (cause !== undefined) {
			log(`Sign-in failed (${code}): ${describeErrorForLog(cause)}`);
		}
		res.redirect(302, signInErrorLocation(code, returnTo));
	}

	router.get("/login", async (req, res) => {
		try {
			const { redirectTo, bindingId } = await auth.startSignIn(req.query.returnTo, req.ip);
			res.cookie(flowCookieName(cookie), bindingId, {
				...flowCookieOptions(cookie),
				maxAge: SIGN_IN_FLOW_TTL_SECONDS * 1000,
			});
			res.redirect(302, redirectTo.href);
		} catch (error) {
			if (error instanceof RateLimitedError) {
				res.set("Retry-After", String(error.retryAfterSeconds));
				failSignIn(res, "rate_limited", undefined);
				return;
			}
			// Valkey or the provider is down, or the provider is misconfigured.
			failSignIn(res, "unavailable", error);
		}
	});

	router.get("/callback", async (req, res) => {
		// Single use whatever happens next.
		res.clearCookie(flowCookieName(cookie), flowCookieOptions(cookie));
		try {
			const { sessionId, expiresInSeconds, returnTo } = await auth.completeSignIn(
				rawQuery(req),
				readCookie(req, flowCookieName(cookie)) || undefined,
				readSessionId(req, cookie),
			);
			setSessionCookie(res, sessionId, cookie, expiresInSeconds);
			res.redirect(302, returnTo);
		} catch (error) {
			if (error instanceof SignInFailedError) {
				failSignIn(res, error.code, error.cause, error.returnTo);
				return;
			}
			failSignIn(res, "failed", error);
		}
	});

	router.post("/logout", async (req, res) => {
		const sessionId = readSessionId(req, cookie);
		if (sessionId !== undefined) {
			// If Valkey does not answer this throws (503) and leaves the cookie,
			// so the client can retry: we only say 204 once the delete has run.
			// The timed-out DEL is not cancelled, though: if it was already sent,
			// Valkey runs it when it answers again, and if it was queued while
			// disconnected, ioredis sends it on reconnect. So the session still
			// ends once Valkey is back, even if the client never retries.
			await auth.logout(sessionId);
		}
		clearSessionCookie(res, cookie);
		res.status(204).end();
	});

	router.get(
		"/me",
		instructorHandler((req, res) => {
			res.status(200).json({ user: req.instructor } satisfies AuthUserResponse);
		}),
	);

	return router;
}
