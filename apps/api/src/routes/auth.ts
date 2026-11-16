import { Router, type Request, type RequestHandler } from "express";
import type { z } from "zod";
import {
	loginRequestSchema,
	registerRequestSchema,
	type AuthUserResponse,
} from "@engageed/shared";
import {
	clearSessionCookie,
	instructorHandler,
	readSessionId,
	requireJsonContentType,
	setSessionCookie,
	type SessionCookieOptions,
} from "../middleware/auth";
import { ApiError } from "../middleware/errors";
import {
	EmailTakenError,
	InvalidCredentialsError,
	RateLimitedError,
	type AuthService,
} from "../services/auth";

export const EMAIL_TAKEN = "This email is already in use.";
export const INVALID_CREDENTIALS = "Incorrect email or password.";
export const RATE_LIMITED = "Too many attempts. Try again later.";

/** Parses the body with a shared schema, or throws a 400 with the first message. */
function parseBody<T extends z.ZodType>(schema: T, req: Request): z.infer<T> {
	if (typeof req.body !== "object" || req.body === null || Array.isArray(req.body)) {
		throw new ApiError(400, "The request body must be a JSON object.");
	}
	const parsed = schema.safeParse(req.body);
	if (!parsed.success) {
		throw new ApiError(400, parsed.error.issues[0]?.message ?? "Invalid request.");
	}
	return parsed.data;
}

/** Maps the auth service's expected failures to responses. */
function toApiError(error: unknown): unknown {
	if (error instanceof EmailTakenError) {
		return new ApiError(409, EMAIL_TAKEN);
	}
	if (error instanceof InvalidCredentialsError) {
		return new ApiError(401, INVALID_CREDENTIALS);
	}
	if (error instanceof RateLimitedError) {
		return new ApiError(429, RATE_LIMITED, { "Retry-After": String(error.retryAfterSeconds) });
	}
	return error;
}

export type AuthRouterOptions = {
	auth: AuthService;
	cookie: SessionCookieOptions;
	/** From `createRequireInstructor`. */
	requireInstructor: RequestHandler;
};

/** `/api/auth`: register, login, logout and me. See @engageed/shared's auth.ts. */
export function createAuthRouter({ auth, cookie, requireInstructor }: AuthRouterOptions): Router {
	const router = Router();

	// Answers carry who is signed in; no cache may keep them.
	router.use((_req, res, next) => {
		res.set("Cache-Control", "no-store");
		next();
	});

	// The Content-Type check comes before validation and before any attempt is counted.
	router.post("/register", requireJsonContentType, async (req, res) => {
		const input = parseBody(registerRequestSchema, req);
		try {
			const user = await auth.register(input, req.ip);
			res.status(201).json({ user } satisfies AuthUserResponse);
		} catch (error) {
			throw toApiError(error);
		}
	});

	router.post("/login", requireJsonContentType, async (req, res) => {
		const input = parseBody(loginRequestSchema, req);
		try {
			const { user, sessionId } = await auth.login(input, req.ip, readSessionId(req, cookie));
			setSessionCookie(res, sessionId, cookie);
			res.status(200).json({ user } satisfies AuthUserResponse);
		} catch (error) {
			throw toApiError(error);
		}
	});

	router.post("/logout", requireJsonContentType, async (req, res) => {
		const sessionId = readSessionId(req, cookie);
		if (sessionId !== undefined) {
			// If Valkey is down this throws (503) and keeps the cookie, so the
			// client can retry: the session must really end before we say so.
			await auth.logout(sessionId);
		}
		clearSessionCookie(res, cookie);
		res.status(204).end();
	});

	router.get(
		"/me",
		requireInstructor,
		instructorHandler((req, res) => {
			res.status(200).json({ user: req.instructor } satisfies AuthUserResponse);
		}),
	);

	return router;
}
