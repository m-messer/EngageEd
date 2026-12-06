import { describe, expect, it } from "vitest";
import { createMathsExpressionChecker } from "../../src/maths-expression.js";
import type { MathsExpressionCheckSettings } from "../../src/types.js";
import { INVOCATIONS_PATH, MUED_VERSION } from "../support/lambda-emulator.js";

/**
 * A call its caller abandons at the worker's time limit, against the live
 * maths expression checker behind its proxy (ADR-012). The proxy frees a
 * replica as soon as the caller goes, so if the replica's emulator kept
 * running the abandoned call past that limit, the next call would reach it
 * while it still ran and crash it. This spec abandons one slow check per
 * replica at CHECKER_TIMEOUT_MS's default, sends quick checks straight
 * after, and expects each to answer with its verdict. Like the overlap spec
 * it needs TEST_CHECKER_MATHS_EXPRESSION_URL (default http://127.0.0.1:8090)
 * to be the proxy, is skipped when nothing answers there, and fails instead
 * under REQUIRE_TEST_SERVICES=1.
 */

const servicesRequired = process.env.REQUIRE_TEST_SERVICES === "1";
const baseUrl = (process.env.TEST_CHECKER_MATHS_EXPRESSION_URL ?? "http://127.0.0.1:8090").replace(/\/+$/, "");
const settings: MathsExpressionCheckSettings = {};

/** The worker's default checker time limit, CHECKER_TIMEOUT_MS. */
const CALLER_TIMEOUT_MS = 5_000;

/** The replicas the compose stack runs behind the proxy. */
const REPLICAS = 2;

/** An answer whose evaluation SymPy does not finish within any function timeout the stack sets. */
const SLOW_RESPONSE = "(x+y+z+1)^{40}";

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

describe.runIf(servicesRequired && !reachable)("compareExpressions after an abandoned call (required)", () => {
	it("can reach the compareExpressions proxy", () => {
		expect.fail(`REQUIRE_TEST_SERVICES=1 but no compareExpressions answered at ${baseUrl}`);
	});
});

describe.skipIf(!reachable)("a check sent straight after one its caller abandoned, against the live compareExpressions proxy", () => {
	const checker = createMathsExpressionChecker({ url: baseUrl });

	it(
		"answers with its verdict, since the abandoned call has stopped by the caller's time limit",
		async () => {
			const abandoned = await Promise.allSettled(
				Array.from({ length: REPLICAS }, () =>
					checker.check({ references: ["x"], response: SLOW_RESPONSE, settings }, AbortSignal.timeout(CALLER_TIMEOUT_MS)),
				),
			);
			expect(abandoned.map((outcome) => outcome.status)).toEqual(Array(REPLICAS).fill("rejected"));

			const quick = await Promise.allSettled(
				Array.from({ length: REPLICAS }, () =>
					checker.check({ references: ["2x"], response: "x+x", settings }, AbortSignal.timeout(LIVE_TIMEOUT_MS / 2)),
				),
			);

			const outcomes = quick.map((outcome) => (outcome.status === "fulfilled" ? outcome.value.correct : (outcome.reason as Error).message));
			expect(outcomes).toEqual(Array(REPLICAS).fill(true));
		},
		LIVE_TIMEOUT_MS,
	);
});
