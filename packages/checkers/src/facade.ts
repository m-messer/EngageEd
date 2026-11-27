import type { CheckedQuestionType, CheckerRegistry, CheckerSettingsByType, CheckRequest, CheckResult } from "./types.js";

/** How to build a checker facade. */
export interface CheckerFacadeOptions {
	/**
	 * The adapters, by question type. A type may be left out until its adapter
	 * lands; calling the facade for it then fails as unavailable.
	 */
	checkers: Partial<CheckerRegistry>;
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
	check<Type extends CheckedQuestionType>(
		type: Type,
		request: CheckRequest<CheckerSettingsByType[Type]>,
	): Promise<CheckResult>;
	/** Asks the type's adapter whether two answers are the same answer. */
	equivalent<Type extends CheckedQuestionType>(
		type: Type,
		first: string,
		second: string,
		settings: CheckerSettingsByType[Type],
	): Promise<boolean>;
	/** Whether the facade has an adapter for the type. */
	has(type: CheckedQuestionType): boolean;
}

/** Builds the checker facade over the given adapters. */
export function createCheckerFacade(options: CheckerFacadeOptions): CheckerFacade {
	void options;
	return {
		async check() {
			throw new Error("not implemented");
		},
		async equivalent() {
			throw new Error("not implemented");
		},
		has() {
			throw new Error("not implemented");
		},
	};
}
