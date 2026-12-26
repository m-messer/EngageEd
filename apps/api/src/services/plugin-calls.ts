import { AnswerError, QuestionContentError } from "@engageed/plugin-sdk";

/** A plugin's own code failed. The message says which plugin and at what, and repeats nothing the code threw. */
export class PluginFailedError extends Error {
	constructor(type: string, step: string) {
		super(`the question type plugin ${type} failed while ${step}`);
		this.name = "PluginFailedError";
	}
}

/**
 * Runs a step of a plugin's own code. The refusals the contract gives a
 * plugin pass through; anything else it throws may quote a student's answer,
 * and would reach the log, so it goes no further.
 */
export function callPlugin<Result>(type: string, step: string, call: () => Result): Result {
	try {
		return call();
	} catch (error) {
		if (error instanceof AnswerError || error instanceof QuestionContentError) {
			throw error;
		}
		throw new PluginFailedError(type, step);
	}
}
