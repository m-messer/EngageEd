/**
 * api/auth.ts
 *
 * The instructor auth calls. Instructors sign in only through the institution's
 * single sign-on: the browser navigates (a full page load, not XHR) to
 * {@link signInUrl}, and the API sends it back signed in. The API keeps the
 * session in an httpOnly cookie, so nothing here sees or stores a token; every
 * call is a same-origin request to a relative `/api/...` URL (proxied by Vite in
 * development and by the web container in production).
 */

import {
	type AuthUser,
	authUserResponseSchema,
	safeReturnTo,
} from "@engageed/shared";
import axios from "axios";
import { type ErrorLike, errorStatus, JSON_REQUEST } from "./client";
import { PARTICIPANTS_URL } from "./participants";
import { PRESENTERS_URL } from "./presenters";

// Re-exported so existing imports keep working; the definitions live in ./client.
export { CONNECTION_ERROR_MESSAGE, errorMessage, errorStatus } from "./client";

export const AUTH_ENDPOINTS = {
	logout: "/api/auth/logout",
	me: "/api/auth/me",
} as const;

/** Starts single sign-on. A page the browser navigates to, never an XHR endpoint. */
export const SIGN_IN_ENDPOINT = "/api/auth/login";

/**
 * The URL that starts single sign-on and brings the instructor back to
 * `returnTo` afterwards. Anything that is not a same-origin path (another
 * site, `//evil`, a missing value) becomes the instructor home page.
 */
export function signInUrl(returnTo?: unknown): string {
	return `${SIGN_IN_ENDPOINT}?returnTo=${encodeURIComponent(safeReturnTo(returnTo))}`;
}

/** `POST /api/auth/logout`. */
export async function logout(): Promise<void> {
	await axios.post(AUTH_ENDPOINTS.logout, {}, JSON_REQUEST);
}

/**
 * `GET /api/auth/me`. Resolves to the signed-in instructor, or `null` when the
 * API answers 401. Any other failure (network, 503, unexpected body) rejects,
 * because it says nothing about whether the instructor is signed in.
 */
export async function fetchCurrentUser(): Promise<AuthUser | null> {
	try {
		const response = await axios.get(AUTH_ENDPOINTS.me, { headers: JSON_REQUEST.headers });
		return authUserResponseSchema.parse(response.data).user;
	} catch (error) {
		if (errorStatus(error) === 401) {
			return null;
		}
		throw error;
	}
}

/** Calls whose 401 means "not signed in", not "session ended". */
const SESSION_CHECK_EXEMPT: readonly string[] = Object.values(AUTH_ENDPOINTS);

/** The URL itself, or any URL beneath it. */
function isAtOrUnder(url: string, base: string): boolean {
	return url === base || url.startsWith(`${base}/`);
}

/**
 * The student and paired projector calls too: their 401 means "not joined" or
 * "not paired", and says nothing about an instructor's sign-in.
 */
function isSessionCheckExempt(url: string): boolean {
	return SESSION_CHECK_EXEMPT.includes(url) || isAtOrUnder(url, PARTICIPANTS_URL) || isAtOrUnder(url, PRESENTERS_URL);
}

/**
 * Builds the rejected-response handler that reports a 401 from any API call
 * other than the auth, participant and paired projector endpoints. It always
 * re-rejects, so callers still see the error.
 */
export function createUnauthorizedHandler(onUnauthorized: () => void) {
	return (error: unknown) => {
		const url = (error as ErrorLike | null | undefined)?.config?.url ?? "";
		if (errorStatus(error) === 401 && !isSessionCheckExempt(url)) {
			onUnauthorized();
		}
		return Promise.reject(error);
	};
}

/** Registers {@link createUnauthorizedHandler} on the shared axios instance. */
export function installUnauthorizedInterceptor(onUnauthorized: () => void): number {
	return axios.interceptors.response.use(undefined, createUnauthorizedHandler(onUnauthorized));
}
