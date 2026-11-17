/**
 * api/client.ts
 *
 * What every API module shares: the JSON request options and the mapping
 * from a failed request to a status code and a message the user can read.
 * Calls go through the default axios instance to relative `/api/...` URLs, so
 * the 401 interceptor installed by the router guard sees all of them.
 */

import { errorResponseSchema } from "@engageed/shared";

export const CONNECTION_ERROR_MESSAGE = "Cannot connect to server, please try again later.";

export const JSON_HEADERS = {
	"Accept": "application/json",
	"Content-Type": "application/json",
} as const;

/**
 * Options for a state-changing request. The API answers 415 unless the body
 * is declared as JSON, so a call without a body must still send one (`{}`):
 * axios drops the Content-Type header when there is no data.
 */
export const JSON_REQUEST = {
	headers: JSON_HEADERS,
};

/** Options for a GET. */
export const JSON_READ = {
	headers: { Accept: JSON_HEADERS.Accept },
};

export interface ErrorLike {
	response?: { status?: number, data?: unknown }
	config?: { url?: string }
}

/** The HTTP status of a failed request, or `undefined` when no response arrived. */
export function errorStatus(error: unknown): number | undefined {
	return (error as ErrorLike | null | undefined)?.response?.status;
}

/**
 * The message to show the user for a failed request: the server's `error`
 * string when it sent one, otherwise the generic connection message (network
 * failure, a proxy error page, or a body that is not the API's error shape).
 */
export function errorMessage(error: unknown): string {
	const parsed = errorResponseSchema.safeParse((error as ErrorLike | null | undefined)?.response?.data);
	return parsed.success ? parsed.data.error : CONNECTION_ERROR_MESSAGE;
}
