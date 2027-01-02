import type { CookieOptions, NextFunction, Request, RequestHandler, Response } from "express";
import { type AuthUser, SESSION_SOCKET_ERRORS } from "@engageed/shared";
import type { AuthService } from "../services/auth";
import { ApiError } from "./errors";

declare global {
	// eslint-disable-next-line @typescript-eslint/no-namespace
	namespace Express {
		interface Request {
			/** The signed-in instructor; set by `requireInstructor` and nothing else. */
			instructor?: AuthUser;
		}
	}
}

/** A request that has been through `requireInstructor`: `instructor` is set. */
export type InstructorRequest<
	P = Record<string, string>,
	ResBody = unknown,
	ReqBody = unknown,
> = Request<P, ResBody, ReqBody> & { instructor: AuthUser };

/**
 * The signed-in instructor of a request that has been through
 * `requireInstructor`. Throws (a 500) if it has not, so a route that forgot
 * the middleware fails loudly instead of running without an owner.
 */
export function signedInInstructor(req: Request): AuthUser {
	if (!req.instructor) {
		throw new Error("signedInInstructor: requireInstructor did not run for this route");
	}
	return req.instructor;
}

/**
 * Wraps a handler that runs after `requireInstructor`, so its `req.instructor`
 * is typed as set. If the middleware is missing it throws (a 500) rather than
 * run without an owner.
 *
 *   router.get("/collections", requireInstructor, instructorHandler(async (req, res) => {
 *     res.json(await collections.listFor(req.instructor.id));
 *   }));
 */
export function instructorHandler<P = Record<string, string>, ResBody = unknown, ReqBody = unknown>(
	handler: (
		req: InstructorRequest<P, ResBody, ReqBody>,
		res: Response<ResBody>,
		next: NextFunction,
	) => unknown,
): RequestHandler<P, ResBody, ReqBody> {
	return (req, res, next) => {
		signedInInstructor(req as unknown as Request);
		return handler(req as InstructorRequest<P, ResBody, ReqBody>, res, next);
	};
}

export type SessionCookieOptions = {
	/** Sets Secure, and the __Host- name prefix that needs it. */
	secure: boolean;
	/**
	 * The longest Max-Age the cookie gets: the session's idle lifetime. A
	 * session near its absolute cap gets a shorter one, so the cookie never
	 * outlives the session.
	 */
	maxAgeSeconds: number;
};

export const SESSION_COOKIE_NAME = "engageed_session";
/** With Secure, the __Host- prefix also pins the cookie to this host and Path=/. */
export const SECURE_SESSION_COOKIE_NAME = "__Host-engageed_session";

export function sessionCookieName({ secure }: SessionCookieOptions): string {
	return secure ? SECURE_SESSION_COOKIE_NAME : SESSION_COOKIE_NAME;
}

/** httpOnly, SameSite=Lax, Path=/ and no Domain; Secure when asked. Shared by every cookie the API sets. */
export function baseCookieOptions({ secure }: { secure: boolean }): CookieOptions {
	return { httpOnly: true, sameSite: "lax", path: "/", secure };
}

/** The value of the cookie `name` in the request, if any. */
export function readCookie(req: Request, name: string): string | undefined {
	return cookieFromHeader(req.headers.cookie, name);
}

/**
 * The session id from a Cookie header, as `readSessionId` reads it from a
 * request; for Socket.IO's handshake, which is not an Express request.
 */
export function sessionIdFromCookieHeader(header: string | undefined, options: SessionCookieOptions): string | undefined {
	return cookieFromHeader(header, sessionCookieName(options)) || undefined;
}

/** The value of the cookie `name` in a Cookie header, if any. */
export function cookieFromHeader(header: string | undefined, name: string): string | undefined {
	if (!header) {
		return undefined;
	}
	for (const pair of header.split(";")) {
		const separator = pair.indexOf("=");
		if (separator !== -1 && pair.slice(0, separator).trim() === name) {
			return pair.slice(separator + 1).trim();
		}
	}
	return undefined;
}

export function readSessionId(req: Request, options: SessionCookieOptions): string | undefined {
	return readCookie(req, sessionCookieName(options)) || undefined;
}

/** Sets the session cookie to live as long as the session has left, at most `options.maxAgeSeconds`. */
export function setSessionCookie(
	res: Response,
	sessionId: string,
	options: SessionCookieOptions,
	sessionExpiresInSeconds: number,
): void {
	res.cookie(sessionCookieName(options), sessionId, {
		...baseCookieOptions(options),
		maxAge: Math.min(options.maxAgeSeconds, sessionExpiresInSeconds) * 1000,
	});
}

export function clearSessionCookie(res: Response, options: SessionCookieOptions): void {
	res.clearCookie(sessionCookieName(options), baseCookieOptions(options));
}

/** The 401 sentence; live updates refuse with the same one. */
export const NOT_SIGNED_IN = SESSION_SOCKET_ERRORS.notSignedIn;

/**
 * Builds the middleware that signs a request in. It loads the session from
 * the cookie, sets `req.instructor` (id, email and display name) and renews
 * the cookie, or answers 401 `{ error }` and clears a stale cookie. A Valkey
 * or Postgres outage is a 503. `createApp` puts it in front of every `/api`
 * route except `PUBLIC_API_ROUTES`; routes do not add it themselves.
 */
export function createRequireInstructor(auth: AuthService, cookie: SessionCookieOptions): RequestHandler {
	return async (req, res, next) => {
		const sessionId = readSessionId(req, cookie);
		if (sessionId === undefined) {
			throw new ApiError(401, NOT_SIGNED_IN);
		}
		const session = await auth.authenticate(sessionId);
		if (!session) {
			clearSessionCookie(res, cookie);
			throw new ApiError(401, NOT_SIGNED_IN);
		}
		req.instructor = session.user;
		// The session's TTL just restarted; restart the cookie's to match.
		setSessionCookie(res, sessionId, cookie, session.expiresInSeconds);
		next();
	};
}

/**
 * The only `/api` routes a request may reach without signing in, as
 * "METHOD /full/path". Everything else under `/api` is behind
 * `requireInstructor`. Adding to this list is a security decision: the test
 * in tests/spec/app.routes.spec.ts holds the same list and must change too.
 */
export const PUBLIC_API_ROUTES: readonly string[] = [
	"GET /api/auth/login",
	"GET /api/auth/callback",
	"POST /api/auth/logout",
	// Students join and read who they are with a participant token (ADR-008), never a sign-in.
	"POST /api/participants",
	"GET /api/participants/me",
	// ... and read the open question and answer it with the same token (ADR-009).
	"GET /api/participants/me/question",
	"PUT /api/participants/me/response",
	// ... and ask how the open question's checker reads the maths they are typing (ADR-014).
	"POST /api/participants/me/preview",
	// ... and ask, list and withdraw their audience questions (F18).
	"POST /api/participants/me/qa",
	"GET /api/participants/me/qa",
	"DELETE /api/participants/me/qa",
	// Anyone's browser lists the installed plugins: students never sign in, and a plugin's browser code holds no secret (ADR-016).
	"GET /api/plugins",
	// A projector pairs with a single-use code and reads its session's screen with the presenter token, never a sign-in (ADR-017).
	"POST /api/presenters",
	"GET /api/presenters/me/screen",
];

/**
 * Mounted on `/api` by `createApp` ahead of every API router: lets the
 * `PUBLIC_API_ROUTES` through and runs `requireInstructor` for everything
 * else, so a new route is private unless someone deliberately makes it
 * public. Matching is exact and case-sensitive, so a variant spelling of a
 * public path (a trailing slash, other letter case) needs a session: it fails
 * closed.
 */
export function createApiGuard(requireInstructor: RequestHandler): RequestHandler {
	const open = new Set(PUBLIC_API_ROUTES);
	return function apiGuard(req, res, next) {
		if (open.has(`${req.method} ${req.baseUrl}${req.path}`)) {
			next();
			return;
		}
		return requireInstructor(req, res, next);
	};
}

const UNSUPPORTED_MEDIA_TYPE = "Requests must be sent as application/json.";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Refuses (415) a request whose method can change state (anything but GET,
 * HEAD and OPTIONS) unless its Content-Type is application/json, body or no
 * body. An HTML form cannot send that type, and a cross-origin script cannot
 * send it without a CORS preflight, which this API never grants. `createApp`
 * mounts it on all of `/api`.
 */
export const requireJsonContentType: RequestHandler = (req, _res, next) => {
	if (SAFE_METHODS.has(req.method)) {
		next();
		return;
	}
	const type = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
	if (type !== "application/json") {
		throw new ApiError(415, UNSUPPORTED_MEDIA_TYPE);
	}
	next();
};
