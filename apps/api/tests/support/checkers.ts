import {
	type Checker,
	type CheckerFacade,
	CheckerRejectedError,
	type CheckerSettingsByType,
	createCheckerFacade,
} from "@engageed/checkers";
import { createFakeChecker, type FakeCheckerBehaviour, type FakeCheckerCalls } from "@engageed/checkers/testing";

/*
 * F12 "maths input", slice 6 (maths-expression-api): the API's checker
 * facade in tests. The facade is the real one from @engageed/checkers, over
 * the fake checker from @engageed/checkers/testing, so no test here needs the
 * checker containers. The API is given it as `checkers` (see
 * tests/support/questions.ts and tests/support/live-sessions.ts).
 */

type MathsSettings = CheckerSettingsByType["mathsExpression"];

/** The time limit of each call in these tests: short, so a hanging checker fails the save quickly. */
export const TEST_CHECKER_TIMEOUT_MS = 200;

export type RecordedFacade = {
	facade: CheckerFacade;
	/** Every call the maths expression checker received, in order. */
	calls: FakeCheckerCalls<MathsSettings>;
	/** How many calls, of either kind, the checker has received so far. */
	callCount(): number;
	/**
	 * Each LaTeX the checker was asked to read against itself: a check whose
	 * references are that LaTeX alone and whose response is the same LaTeX,
	 * or an `equivalent` of the LaTeX with itself (ADR-013, "Authoring").
	 */
	selfChecked(): string[];
};

/** A checker that answers as `inner` does, except that it cannot read any LaTeX in `unreadable`. */
function refusing(inner: Checker<MathsSettings>, unreadable: readonly string[]): Checker<MathsSettings> {
	const cannotRead = (...latex: string[]) => latex.some((each) => unreadable.includes(each));
	return {
		async check(request, signal) {
			const answer = await inner.check(request, signal);
			if (cannotRead(request.response, ...request.references)) {
				throw new CheckerRejectedError();
			}
			return answer;
		},
		async equivalent(first, second, settings, signal) {
			const answer = await inner.equivalent(first, second, settings, signal);
			if (cannotRead(first, second)) {
				throw new CheckerRejectedError();
			}
			return answer;
		},
	};
}

/**
 * The real facade over a fake maths expression checker that behaves as
 * `behaviour` says (by default: every answer reads, and is equivalent to
 * itself and correct against itself), and that cannot read any LaTeX in
 * `unreadable`. The fake records every call.
 */
export function recordedFacade(
	{ behaviour, unreadable = [], timeoutMs = TEST_CHECKER_TIMEOUT_MS }: {
		behaviour?: FakeCheckerBehaviour;
		unreadable?: readonly string[];
		timeoutMs?: number;
	} = {},
): RecordedFacade {
	const fake = createFakeChecker<MathsSettings>(behaviour ?? { mode: "answer" });
	// Any answer checked against itself is correct, whichever way the API asks.
	const selfCorrect: Checker<MathsSettings> = {
		async check(request, signal) {
			const answer = await fake.check(request, signal);
			return request.references.includes(request.response) ? { ...answer, correct: true } : answer;
		},
		equivalent: (first, second, settings, signal) => fake.equivalent(first, second, settings, signal),
	};
	const facade = createCheckerFacade({
		checkers: { mathsExpression: refusing(selfCorrect, unreadable) },
		timeoutMs,
		log: () => undefined,
	});
	return {
		facade,
		calls: fake.calls,
		callCount: () => fake.calls.check.length + fake.calls.equivalent.length,
		selfChecked: () => [
			...fake.calls.check
				.filter(({ references, response }) => references.length === 1 && references[0] === response)
				.map(({ response }) => response),
			...fake.calls.equivalent.filter(({ first, second }) => first === second).map(({ first }) => first),
		],
	};
}

/**
 * A facade that hands every call to whichever recorded facade it was last
 * told to `use`, so a test can bring a checker down, or up, between saves.
 */
export function switchableFacade(initial: RecordedFacade): { facade: CheckerFacade; use(next: RecordedFacade): void } {
	let current = initial;
	return {
		facade: {
			check: (type, checkRequest) => current.facade.check(type, checkRequest),
			equivalent: (type, first, second, settings) => current.facade.equivalent(type, first, second, settings),
			has: (type) => current.facade.has(type),
		},
		use(next) {
			current = next;
		},
	};
}
