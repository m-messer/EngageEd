import { describe, expect, it } from "vitest";
import type { StackAnswerTest } from "../../src/schemas.js";
import { createStackChecker } from "../../src/checker.js";

/**
 * Overlapping checks against the live STACK API. goemaxima keeps a pool of
 * Maxima processes and queues calls beyond it, and the API is stateless, so
 * calls sent at once must each come back with their own verdict. Recorded
 * when the images were chosen: 64 calls at once all answered correctly. This
 * spec fires several checks at once at TEST_CHECKER_STACK_URL (default
 * http://127.0.0.1:8091). It is skipped when nothing answers there, and
 * fails instead under REQUIRE_TEST_SERVICES=1 (set by
 * `npm run test:integration`).
 */

const servicesRequired = process.env.REQUIRE_TEST_SERVICES === "1";
const baseUrl = (process.env.TEST_CHECKER_STACK_URL ?? "http://127.0.0.1:8091").replace(/\/+$/, "");
const LIVE_TIMEOUT_MS = 60_000;

async function stackAnswers(): Promise<boolean> {
	try {
		const response = await fetch(`${baseUrl}/grade`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				questionDefinition:
					'<quiz><question type="stack"><name><text>EngageEd probe</text></name><questionvariables><text>ta1: 1;</text></questionvariables></question></quiz>',
				seed: null,
				lang: "en",
				answers: { ans1: "1" },
			}),
			signal: AbortSignal.timeout(10_000),
		});
		if (!response.ok) {
			return false;
		}
		const body = (await response.json()) as { isgradable?: unknown };
		return body.isgradable === true;
	} catch {
		return false;
	}
}

const reachable = await stackAnswers();

describe.runIf(servicesRequired && !reachable)("the STACK API under overlapping checks (required)", () => {
	it("can reach the STACK API", () => {
		expect.fail(`REQUIRE_TEST_SERVICES=1 but no STACK API graded an answer at ${baseUrl}`);
	});
});

describe.skipIf(!reachable)("overlapping checks against the live STACK API", () => {
	const checker = createStackChecker({ url: baseUrl });

	const cases: { answerTest: StackAnswerTest; teacher: string; response: string; correct: boolean }[] = [
		{ answerTest: "AlgEquiv", teacher: "2x", response: "x+x", correct: true },
		{ answerTest: "AlgEquiv", teacher: "2x", response: "3x", correct: false },
		{ answerTest: "AlgEquiv", teacher: "\\frac{x}{2}", response: "\\frac{1}{2}x", correct: true },
		{ answerTest: "EqualComAss", teacher: "x+1", response: "1+x", correct: true },
		{ answerTest: "EqualComAss", teacher: "2x", response: "x+x", correct: false },
		{ answerTest: "FacForm", teacher: "x^{2}-1", response: "(x-1)(x+1)", correct: true },
		{ answerTest: "FacForm", teacher: "x^{2}-1", response: "x^2-1", correct: false },
		{ answerTest: "Expanded", teacher: "x^{2}+2x+1", response: "(x+1)^2", correct: false },
	];

	it(
		`answers ${cases.length} checks sent at once, each with its own verdict`,
		async () => {
			const settled = await Promise.allSettled(
				cases.map(({ answerTest, teacher, response }) =>
					checker.check(
						{ references: [teacher], response, settings: { answerTest } },
						AbortSignal.timeout(LIVE_TIMEOUT_MS),
					),
				),
			);

			const outcomes = settled.map((outcome) =>
				outcome.status === "fulfilled" ? outcome.value.correct : (outcome.reason as Error).name,
			);
			expect(outcomes).toEqual(cases.map(({ correct }) => correct));
		},
		LIVE_TIMEOUT_MS,
	);
});
