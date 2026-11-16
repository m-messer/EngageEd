/**
 * A backing service (Valkey, for now) did not answer in time or refused the
 * connection. The error handler turns it into a 503 and logs `cause`; the
 * client only sees a generic message.
 */
export class DependencyUnavailableError extends Error {
	readonly cause: unknown;

	constructor(
		readonly dependency: string,
		cause?: unknown,
	) {
		super(`${dependency} is unavailable`);
		this.name = "DependencyUnavailableError";
		this.cause = cause;
	}
}
