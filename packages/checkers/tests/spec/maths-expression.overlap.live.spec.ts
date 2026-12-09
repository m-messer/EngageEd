import { describe, expect, it } from "vitest";
import { createMathsExpressionChecker } from "../../src/maths-expression.js";
import type { MathsExpressionCheckSettings } from "../../src/types.js";
import { INVOCATIONS_PATH, MUED_VERSION } from "../support/lambda-emulator.js";

/**
 * Overlapping checks against the live maths expression checker. The Lambda
 * runtime interface emulator in the compareExpressions image crashes when a
 * second call reaches it while one runs, so the stack puts an HAProxy in
 * front of the replicas that hands each replica one call at a time and
 * queues the rest (ADR-012). This spec fires several checks at once at
 * TEST_CHECKER_MATHS_EXPRESSION_URL (default http://127.0.0.1:8090), which
 * must be that proxy, and expects every one to answer with its verdict. It
 * is skipped when nothing answers there, and fails instead under
 * REQUIRE_TEST_SERVICES=1 (set by `npm run test:integration`).
 */

const servicesRequired = process.env.REQUIRE_TEST_SERVICES === "1";
const baseUrl = (process.env.TEST_CHECKER_MATHS_EXPRESSION_URL ?? "http://127.0.0.1:8090").replace(/\/+$/, "");
const settings: MathsExpressionCheckSettings = {};
const LIVE_TIMEOUT_MS = 60_000;

async function checkerAnswers(): Promise<boolean> {
	try {
		const response = await fetch(`${baseUrl}${INVOCATIONS_PATH}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				rawPath: "/evaluate",
				headers: { "X-Api-Version": MUED_VERSION },
				body: JSON.stringify({
					submission: { type: "MATH", content: { expression: "1" } },
					configuration: { params: { is_latex: true } },
					preSubmissionFeedback: { enabled: true },
				}),
			}),
			signal: AbortSignal.timeout(5_000),
		});
		return response.ok;
	} catch {
		return false;
	}
}

const reachable = await checkerAnswers();

describe.runIf(servicesRequired && !reachable)("compareExpressions behind its proxy (required)", () => {
	it("can reach the compareExpressions proxy", () => {
		expect.fail(`REQUIRE_TEST_SERVICES=1 but no compareExpressions answered at ${baseUrl}`);
	});
});

describe.skipIf(!reachable)("overlapping checks against the live compareExpressions proxy", () => {
	const checker = createMathsExpressionChecker({ url: baseUrl });

	const cases = [
		{ references: ["2x"], response: "x+x", correct: true },
		{ references: ["2x"], response: "3x", correct: false },
		{ references: ["\\frac{x}{2}"], response: "\\frac{1}{2}x", correct: true },
		{ references: ["x^{2}"], response: "x\\cdot x", correct: true },
		{ references: ["2x+2"], response: "2(x+1)", correct: true },
		{ references: ["x^{2}"], response: "2x", correct: false },
		{ references: ["x+1"], response: "1+x", correct: true },
		{ references: ["x-1"], response: "1-x", correct: false },
	];

	it(
		`answers ${cases.length} checks sent at once, each with its own verdict`,
		async () => {
			const settled = await Promise.allSettled(
				cases.map(({ references, response }) =>
					checker.check({ references, response, settings }, AbortSignal.timeout(LIVE_TIMEOUT_MS)),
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
