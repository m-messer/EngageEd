import {
	type Checker,
	type CheckerFacade,
	CheckerRejectedError,
	createCheckerFacade,
} from "@engageed/checkers";
import type { MathsExpressionCheckSettings } from "@engageed/plugin-maths-expression/server";
import type { StackCheckSettings } from "@engageed/plugin-stack/server";
import { createFakeChecker, type FakeCheckerBehaviour, type FakeCheckerCalls } from "@engageed/checkers/testing";

/*
 * F12 "maths input", slice 6 (maths-expression-api): the API's checker
 * facade in tests. The facade is the real one from @engageed/checkers, over
 * the fake checker from @engageed/checkers/testing, so no test here needs the
 * checker containers. The API is given it as `checkers` (see
 * tests/support/questions.ts and tests/support/live-sessions.ts). Slice 10
 * (stack-api) adds a fake STACK checker beside the maths expression one.
 */

type MathsSettings = MathsExpressionCheckSettings;
type StackSettings = StackCheckSettings;

/**
 * The STACK answer tests that judge the form an answer is written in as
 * well as its value. Under them, a teacher answer not written in that form
 * fails a check against itself, as it would in STACK, although STACK reads
 * it (F12 slice 10, stack-api).
 */
const FORM_TESTS: readonly StackSettings["answerTest"][] = ["FacForm", "Expanded"];

/** The time limit of each call in these tests: short, so a hanging checker fails the save quickly. */
export const TEST_CHECKER_TIMEOUT_MS = 200;

export type RecordedFacade = {
	facade: CheckerFacade;
	/** Every call the maths expression checker received, in order. */
	calls: FakeCheckerCalls<MathsSettings>;
	/** Every call the STACK checker received, in order (F12 slice 10, stack-api). */
	stackCalls: FakeCheckerCalls<StackSettings>;
	/** How many calls, of either kind, to either checker, have been received so far. */
	callCount(): number;
	/**
	 * Each LaTeX either checker was asked to read against itself: a check
	 * whose references are that LaTeX alone and whose response is the same
	 * LaTeX, or an `equivalent` of the LaTeX with itself (ADR-013,
	 * "Authoring").
	 */
	selfChecked(): string[];
};

/** A checker that answers as `inner` does, except that it cannot read any LaTeX in `unreadable`. */
function refusing<Settings>(inner: Checker<Settings>, unreadable: readonly string[]): Checker<Settings> {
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

/** The LaTeX in `calls` that was read against itself, by `check` or by `equivalent`. */
function selfCheckedIn<Settings>(calls: FakeCheckerCalls<Settings>): string[] {
	return [
		...calls.check
			.filter(({ references, response }) => references.length === 1 && references[0] === response)
			.map(({ response }) => response),
		...calls.equivalent.filter(({ first, second }) => first === second).map(({ first }) => first),
	];
}

/**
 * The real facade over a fake maths expression checker and a fake STACK
 * checker that both behave as `behaviour` says (by default: every answer
 * reads, and is equivalent to itself and correct against itself), and that
 * cannot read any LaTeX in `unreadable`. Each fake records every call.
 *
 * The STACK fake also judges the form of an answer under FacForm and
 * Expanded: any LaTeX in `notInForm` reads, and is equivalent to itself and
 * correct against itself under AlgEquiv and EqualComAss, but a check of it
 * under FacForm or Expanded is incorrect, as STACK marks an unfactored or
 * unexpanded answer.
 */
export function recordedFacade(
	{ behaviour, unreadable = [], notInForm = [], timeoutMs = TEST_CHECKER_TIMEOUT_MS }: {
		behaviour?: FakeCheckerBehaviour;
		unreadable?: readonly string[];
		notInForm?: readonly string[];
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
	const stackFake = createFakeChecker<StackSettings>(behaviour ?? { mode: "answer" });
	const stackSelfCorrect: Checker<StackSettings> = {
		async check(request, signal) {
			const answer = await stackFake.check(request, signal);
			if (!request.references.includes(request.response)) {
				return answer;
			}
			const judgedOnForm = FORM_TESTS.includes(request.settings.answerTest) && notInForm.includes(request.response);
			return { ...answer, correct: !judgedOnForm };
		},
		equivalent: (first, second, settings, signal) => stackFake.equivalent(first, second, settings, signal),
	};
	const facade = createCheckerFacade({
		checkers: {
			"io.github.m-messer.engageed.maths-expression": refusing(selfCorrect, unreadable),
			"io.github.m-messer.engageed.stack": refusing(stackSelfCorrect, unreadable),
		},
		timeoutMs,
		log: () => undefined,
	});
	return {
		facade,
		calls: fake.calls,
		stackCalls: stackFake.calls,
		callCount: () =>
			fake.calls.check.length + fake.calls.equivalent.length + stackFake.calls.check.length + stackFake.calls.equivalent.length,
		selfChecked: () => [...selfCheckedIn(fake.calls), ...selfCheckedIn(stackFake.calls)],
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
			preview: (type, latex, settings) => current.facade.preview(type, latex, settings),
			has: (type) => current.facade.has(type),
		},
		use(next) {
			current = next;
		},
	};
}
