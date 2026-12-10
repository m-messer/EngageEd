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

/** How a rejection may be described beyond the standard options. */
export interface CheckerRejectedErrorOptions extends ErrorOptions {
	/** The input may be good maths, but written in a form the checker cannot check. */
	unsupportedForm?: boolean;
}

/** The backend could not read the input, such as LaTeX it cannot parse. */
export class CheckerRejectedError extends Error {
	override readonly name = "CheckerRejectedError";
	/**
	 * Whether the input was refused for its form rather than as broken maths,
	 * such as a construct outside an adapter's converter, so a preview can say
	 * so (ADR-014).
	 */
	readonly unsupportedForm: boolean;

	constructor(message = "The checker could not read the answer.", options?: CheckerRejectedErrorOptions) {
		super(message, options);
		this.unsupportedForm = options?.unsupportedForm ?? false;
	}
}
