import { CheckerRejectedError } from "./errors.js";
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
			 * What `check` answers for each response, by its exact text. A
			 * response not in the table is incorrect, with nothing read back.
			 */
			results?: Record<string, CheckResult>;
			/**
			 * Classes of equivalent answers: `equivalent` is true when both
			 * answers are in the same class, or are the same string.
			 */
			equivalentClasses?: string[][];
			/**
			 * What `preview` reads each answer back as, by its exact text. An
			 * answer not in the table is read back unchanged.
			 */
			previews?: Record<string, string>;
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
	preview: { latex: string; settings: Settings }[];
}

/** A fake checker, with the calls it received. */
export interface FakeChecker<Settings> extends Checker<Settings> {
	preview: NonNullable<Checker<Settings>["preview"]>;
	calls: FakeCheckerCalls<Settings>;
}

/** Builds a fake checker that behaves as configured. */
export function createFakeChecker<Settings = unknown>(behaviour: FakeCheckerBehaviour): FakeChecker<Settings> {
	const calls: FakeCheckerCalls<Settings> = { check: [], equivalent: [], preview: [] };

	function respond<Answer>(signal: AbortSignal, answer: (tables: AnswerBehaviour) => Answer): Promise<Answer> {
		switch (behaviour.mode) {
			case "answer":
				return Promise.resolve(answer(behaviour));
			case "hang":
				return waitForAbort(signal);
			case "fail":
				return Promise.reject(new TypeError("fetch failed"));
			case "reject":
				return Promise.reject(new CheckerRejectedError());
		}
	}

	return {
		calls,
		check(request, signal) {
			calls.check.push({ references: request.references, response: request.response, settings: request.settings });
			return respond(signal, (tables) => {
				const configured = tables.results?.[request.response];
				if (configured === undefined) {
					return { correct: false };
				}
				return { ...configured };
			});
		},
		equivalent(first, second, settings, signal) {
			calls.equivalent.push({ first, second, settings });
			return respond(signal, (tables) => {
				if (first === second) {
					return true;
				}
				const classes = tables.equivalentClasses ?? [];
				return classes.some((answers) => answers.includes(first) && answers.includes(second));
			});
		},
		preview(response, settings, signal) {
			calls.preview.push({ latex: response, settings });
			return respond(signal, (tables) => ({ reading: tables.previews?.[response] ?? response }));
		},
	};
}

type AnswerBehaviour = Extract<FakeCheckerBehaviour, { mode: "answer" }>;

/** Settles only when the signal fires, rejecting with its reason; at once if it already has. */
function waitForAbort(signal: AbortSignal): Promise<never> {
	return new Promise((_resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason);
			return;
		}
		signal.addEventListener(
			"abort",
			() => {
				reject(signal.reason);
			},
			{ once: true },
		);
	});
}
