/** A plugin's own code failed. The message says which plugin and at what, and repeats nothing the code threw. */
export class PluginFailedError extends Error {
	constructor(type: string, step: string) {
		super(`the question type plugin ${type} failed while ${step}`);
		this.name = "PluginFailedError";
	}
}

/**
 * Runs a step of a plugin's own code. Whatever it throws may quote a
 * student's answer, and would reach the log or a stored job, so it goes no
 * further. The one exception is `refusal`, the class of error the plugin
 * contract gives that step to refuse what somebody sent.
 */
export function callPlugin<Result>(
	type: string,
	step: string,
	call: () => Result,
	refusal?: new (message: string) => Error,
): Result {
	try {
		return call();
	} catch (error) {
		if (refusal !== undefined && error instanceof refusal) {
			throw error;
		}
		throw new PluginFailedError(type, step);
	}
}
