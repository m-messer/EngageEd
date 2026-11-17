import { Router, type Request } from "express";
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

/** The 429 text, which the web app shows as it is: the wait in whole minutes, rounded up. */
export function rateLimitedMessage(retryAfterSeconds: number): string {
	const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
	return `Too many attempts. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
}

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
		return new ApiError(429, rateLimitedMessage(error.retryAfterSeconds), {
			"Retry-After": String(error.retryAfterSeconds),
		});
	}
	return error;
}

export type AuthRouterOptions = {
	auth: AuthService;
	cookie: SessionCookieOptions;
};

/**
 * `/api/auth`: register, login, logout and me. See @engageed/shared's auth.ts.
 * `createApp` mounts it behind the `/api` JSON Content-Type check and the
 * `/api` guard, which leaves register, login and logout public and signs
 * every other route in, including /me.
 */
export function createAuthRouter({ auth, cookie }: AuthRouterOptions): Router {
	const router = Router();

	// Answers carry who is signed in; no cache may keep them.
	router.use((_req, res, next) => {
		res.set("Cache-Control", "no-store");
		next();
	});

	router.post("/register", async (req, res) => {
		const input = parseBody(registerRequestSchema, req);
		try {
			const user = await auth.register(input, req.ip);
			res.status(201).json({ user } satisfies AuthUserResponse);
		} catch (error) {
			throw toApiError(error);
		}
	});

	router.post("/login", async (req, res) => {
		const input = parseBody(loginRequestSchema, req);
		try {
			const { user, sessionId, expiresInSeconds } = await auth.login(input, req.ip, readSessionId(req, cookie));
			setSessionCookie(res, sessionId, cookie, expiresInSeconds);
			res.status(200).json({ user } satisfies AuthUserResponse);
		} catch (error) {
			throw toApiError(error);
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
