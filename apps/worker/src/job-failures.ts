import { CheckerRejectedError, CheckerTimeoutError, CheckerUnavailableError } from "@engageed/checkers";
import { DrizzleQueryError } from "drizzle-orm/errors";

/** What went wrong with a query, as the driver's code: its message may repeat a value. */
function codeOf(cause: unknown): string {
	const code = typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
	return typeof code === "string" ? `code ${code}` : "without a code, as when Postgres does not answer";
}

/**
 * The error to fail a job with. Its message and stack are logged, and BullMQ
 * keeps both in Valkey, so they must not repeat an answer: a failed query's
 * message lists its parameters, and a checker error's may be a plugin's own
 * words. What else a plugin throws never gets this far (`callPlugin`).
 */
export function safeJobFailure(error: unknown): unknown {
	if (error instanceof DrizzleQueryError) {
		return new Error(`a database query failed (${codeOf(error.cause)})`);
	}
	for (const CheckerError of [CheckerUnavailableError, CheckerTimeoutError, CheckerRejectedError]) {
		if (error instanceof CheckerError) {
			// The class's own message.
			return new CheckerError();
		}
	}
	return error;
}

/** Runs a job so that what it fails with is safe to log and to keep. */
export async function failingSafely(work: () => Promise<void>): Promise<void> {
	try {
		await work();
	} catch (error) {
		throw safeJobFailure(error);
	}
}
