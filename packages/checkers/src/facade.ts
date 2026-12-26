import { CheckerRejectedError, CheckerTimeoutError, CheckerUnavailableError } from "./errors.js";
import type { CheckedQuestionType, Checker, CheckRequest, CheckResult, PreviewResult } from "./types.js";

/** How to build a checker facade. */
export interface CheckerFacadeOptions {
	/**
	 * The adapters, keyed by the question type of each installed plugin with
	 * a checker part (ADR-015). Calling the facade for a type without one
	 * fails as unavailable.
	 */
	checkers: Readonly<Partial<Record<CheckedQuestionType, Checker<unknown>>>>;
	/** The time limit for each call, in milliseconds, from the app's configuration. */
	timeoutMs: number;
	/** Where to log each call's type, outcome and time taken. Answers are never logged. */
	log?: (message: string) => void;
}

/**
 * The only way the worker and the API reach a checker (ADR-012). Each call
 * runs under its own time limit and fails only with `CheckerTimeoutError`,
 * `CheckerUnavailableError` or `CheckerRejectedError`.
 */
export interface CheckerFacade {
	/** Checks a response against its references with the type's adapter. */
	check(type: CheckedQuestionType, request: CheckRequest<unknown>): Promise<CheckResult>;
	/** Asks the type's adapter whether two answers are the same answer. */
	equivalent(type: CheckedQuestionType, first: string, second: string, settings: unknown): Promise<boolean>;
	/** Asks the type's adapter how it reads an answer before it is sent (ADR-014). */
	preview(type: CheckedQuestionType, response: string, settings: unknown): Promise<PreviewResult>;
	/** Whether the facade has an adapter for the type. */
	has(type: CheckedQuestionType): boolean;
}

/** Builds the checker facade over the given adapters. */
export function createCheckerFacade(options: CheckerFacadeOptions): CheckerFacade {
	/** The type's adapter, from the record's own keys only, so a prototype key such as "constructor" is never a type. */
	function checkerFor(type: CheckedQuestionType): Checker<unknown> | undefined {
		if (!Object.hasOwn(options.checkers, type)) {
			return undefined;
		}
		return options.checkers[type];
	}

	async function run<Answer>(
		type: CheckedQuestionType,
		operation: "check" | "equivalent" | "preview",
		call: (checker: Checker<unknown>, signal: AbortSignal) => Promise<Answer>,
	): Promise<Answer> {
		const started = performance.now();
		const checker = checkerFor(type);
		if (checker === undefined) {
			options.log?.(`checker ${type} ${operation}: CheckerUnavailableError, no checker for this type`);
			throw new CheckerUnavailableError(`No checker is registered for ${type}.`);
		}
		const signal = AbortSignal.timeout(options.timeoutMs);
		try {
			const answer = await withinTimeLimit(call(checker, signal), signal);
			options.log?.(`checker ${type} ${operation}: ok in ${elapsedSince(started)} ms`);
			return answer;
		} catch (error) {
			const mapped = mapFailure(error, signal);
			options.log?.(`checker ${type} ${operation}: ${mapped.name} in ${elapsedSince(started)} ms`);
			throw mapped;
		}
	}

	return {
		check(type, request) {
			return run(type, "check", (checker, signal) => checker.check(request, signal));
		},
		equivalent(type, first, second, settings) {
			return run(type, "equivalent", (checker, signal) => checker.equivalent(first, second, settings, signal));
		},
		preview(type, response, settings) {
			return run(type, "preview", (checker, signal) => {
				if (checker.preview === undefined) {
					throw new CheckerUnavailableError(`The checker for ${type} has no preview.`);
				}
				return checker.preview(response, settings, signal);
			});
		},
		has(type) {
			return checkerFor(type) !== undefined;
		},
	};
}

/**
 * Settles with the call, or rejects with `CheckerTimeoutError` when the
 * signal fires first, so a checker that ignores its signal still cannot
 * hold the caller past the time limit.
 */
function withinTimeLimit<Answer>(call: Promise<Answer>, signal: AbortSignal): Promise<Answer> {
	let stopListening = () => {};
	const timedOut = new Promise<never>((_resolve, reject) => {
		const onAbort = () => {
			reject(new CheckerTimeoutError());
		};
		signal.addEventListener("abort", onAbort, { once: true });
		stopListening = () => {
			signal.removeEventListener("abort", onAbort);
		};
	});
	return Promise.race([call, timedOut]).finally(stopListening);
}

/**
 * Turns whatever a checker threw into one of the facade's three errors. An
 * unknown error's message is never copied, since a backend may have echoed
 * an answer into it.
 */
function mapFailure(error: unknown, signal: AbortSignal): CheckerTimeoutError | CheckerUnavailableError | CheckerRejectedError {
	if (
		error instanceof CheckerTimeoutError ||
		error instanceof CheckerUnavailableError ||
		error instanceof CheckerRejectedError
	) {
		return error;
	}
	if (signal.aborted) {
		return new CheckerTimeoutError();
	}
	return new CheckerUnavailableError();
}

function elapsedSince(started: number): number {
	return Math.round(performance.now() - started);
}
