/**
 * The three failures the checker facade reports (ADR-012). Every other error
 * an adapter throws becomes one of these. Their messages never contain an
 * answer, so they are safe to log.
 */

/** The checker gave no answer within the time limit. */
export class CheckerTimeoutError extends Error {
	override readonly name = "CheckerTimeoutError";

	constructor(message = "The checker did not answer in time.", options?: ErrorOptions) {
		super(message, options);
	}
}

/** The backend could not be reached, answered with an error status or with a body that does not parse. */
export class CheckerUnavailableError extends Error {
	override readonly name = "CheckerUnavailableError";

	constructor(message = "The checker is unavailable.", options?: ErrorOptions) {
		super(message, options);
	}
}

/** The backend could not read the input, such as LaTeX it cannot parse. */
export class CheckerRejectedError extends Error {
	override readonly name = "CheckerRejectedError";

	constructor(message = "The checker could not read the answer.", options?: ErrorOptions) {
		super(message, options);
	}
}
