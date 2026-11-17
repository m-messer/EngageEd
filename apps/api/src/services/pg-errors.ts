import { DependencyUnavailableError } from "./errors";
import { isPostgresUnavailable } from "./postgres";

export const FOREIGN_KEY_VIOLATION = "23503";
export const UNIQUE_VIOLATION = "23505";
export const INVALID_TEXT_REPRESENTATION = "22P02";

export type PgErrorFields = { code?: unknown; constraint?: unknown; message?: unknown };

/** The driver's error, whether or not Drizzle wrapped it in a DrizzleQueryError. */
export function driverError(error: unknown): PgErrorFields {
	if (typeof error !== "object" || error === null) {
		return {};
	}
	const cause = (error as { cause?: unknown }).cause;
	if ("params" in error && typeof cause === "object" && cause !== null) {
		return cause as PgErrorFields;
	}
	return error as PgErrorFields;
}

/**
 * A replacement for a failed query's error that is safe to log. Drizzle's
 * wrapper lists the query parameters (an email, an identity provider subject, a title),
 * and Postgres's `detail` can repeat the whole row. This keeps the store and
 * operation, the SQLSTATE or socket error code, the constraint name and the
 * driver's own message, which names neither parameters nor row values.
 */
export function safeQueryError(store: string, operation: string, error: unknown): Error {
	if (typeof error === "object" && error !== null && "params" in error && !("cause" in error)) {
		return new Error(`${store}: ${operation} failed`);
	}
	const { code, constraint, message } = driverError(error);
	const parts = [code, constraint, message].filter((part) => typeof part === "string" && part !== "");
	return new Error(`${store}: ${operation} failed: ${parts.join(" ")}`);
}

/**
 * What a failed query throws: `DependencyUnavailableError` (a 503) when
 * Postgres is unreachable, otherwise an error that is safe to log. Neither
 * carries the query's parameters.
 */
export function queryFailure(store: string, operation: string, error: unknown): Error {
	const safe = safeQueryError(store, operation, error);
	return isPostgresUnavailable(error) ? new DependencyUnavailableError("postgres", safe) : safe;
}
