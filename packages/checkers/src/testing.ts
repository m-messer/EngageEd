import type { Checker, CheckResult } from "./types.js";

/**
 * A fake checker for unit and integration tests, so they run without the
 * checker containers. It is configured with how to behave rather than with
 * a computer algebra system.
 */

/** How a fake checker answers. */
export type FakeCheckerBehaviour =
	| {
			/** Answer from tables. */
			mode: "answer";
			/**
			 * What `check` answers for each response, by its exact LaTeX. A
			 * response not in the table is incorrect, with no LaTeX read back.
			 */
			results?: Record<string, CheckResult>;
			/**
			 * Classes of equivalent answers: `equivalent` is true when both
			 * answers are in the same class, or are the same string.
			 */
			equivalentClasses?: string[][];
	  }
	| {
			/** Never settle until the signal fires, then reject with its reason. */
			mode: "hang";
	  }
	| {
			/** Reject as an unreachable backend would, with a network-like error. */
			mode: "fail";
	  }
	| {
			/** Reject as a backend that cannot read the input would. */
			mode: "reject";
	  };

/** Every call a fake checker received, in order, for tests to assert on. */
export interface FakeCheckerCalls<Settings> {
	check: { references: string[]; response: string; settings: Settings }[];
	equivalent: { first: string; second: string; settings: Settings }[];
}

/** A fake checker, with the calls it received. */
export interface FakeChecker<Settings> extends Checker<Settings> {
	calls: FakeCheckerCalls<Settings>;
}

/** Builds a fake checker that behaves as configured. */
export function createFakeChecker<Settings = unknown>(behaviour: FakeCheckerBehaviour): FakeChecker<Settings> {
	void behaviour;
	return {
		calls: { check: [], equivalent: [] },
		async check() {
			throw new Error("not implemented");
		},
		async equivalent() {
			throw new Error("not implemented");
		},
	};
}
