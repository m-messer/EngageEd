import { describe, expect, it } from "vitest";
import { CheckerRejectedError } from "../../src/errors.js";
import { createMathsExpressionChecker } from "../../src/maths-expression.js";
import type { MathsExpressionCheckSettings } from "../../src/types.js";
import { INVOCATIONS_PATH, MUED_VERSION } from "../support/lambda-emulator.js";

/**
 * Previews (ADR-014) against the live maths expression preview pool: a
 * second compareExpressions pool, with its own proxy, so that a class typing
 * never queues ahead of the worker's checks. This spec reads answers back
 * through the proxy at TEST_CHECKER_MATHS_EXPRESSION_PREVIEW_URL (default
 * http://127.0.0.1:8092) and fires several previews at once, expecting every
 * one to settle with its read-back. It is skipped when nothing answers
 * there, and fails instead under REQUIRE_TEST_SERVICES=1 (set by
 * `npm run test:integration`).
 */

const servicesRequired = process.env.REQUIRE_TEST_SERVICES === "1";
const baseUrl = (process.env.TEST_CHECKER_MATHS_EXPRESSION_PREVIEW_URL ?? "http://127.0.0.1:8092").replace(/\/+$/, "");
const settings: MathsExpressionCheckSettings = {};
const LIVE_TIMEOUT_MS = 60_000;

async function previewPoolAnswers(): Promise<boolean> {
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

const reachable = await previewPoolAnswers();

function freshSignal(): AbortSignal {
	return AbortSignal.timeout(LIVE_TIMEOUT_MS);
}

describe.runIf(servicesRequired && !reachable)("the compareExpressions preview pool (required)", () => {
	it("can reach the compareExpressions preview proxy", () => {
		expect.fail(`REQUIRE_TEST_SERVICES=1 but no compareExpressions answered at ${baseUrl}`);
	});
});

describe.skipIf(!reachable)("previews against the live compareExpressions preview pool", () => {
	const checker = createMathsExpressionChecker({ url: baseUrl });

	function previewOf(latex: string) {
		if (checker.preview === undefined) {
			throw new Error("the maths expression adapter has no preview");
		}
		return checker.preview(latex, settings, freshSignal());
	}

	it(
		"reads a fraction back as the LaTeX it was sent",
		async () => {
			await expect(previewOf("\\frac{x^2}{2}")).resolves.toEqual({ reading: "\\frac{x^2}{2}" });
		},
		LIVE_TIMEOUT_MS,
	);

	it(
		"reads a sum with a function back as the LaTeX it was sent",
		async () => {
			await expect(previewOf("\\frac{x^2}{2}+\\sin(x)")).resolves.toEqual({ reading: "\\frac{x^2}{2}+\\sin(x)" });
		},
		LIVE_TIMEOUT_MS,
	);

	it.each(["x^", "x+", "\\frac{1}{"])(
		"rejects %s, which does not parse",
		async (latex) => {
			await expect(previewOf(latex)).rejects.toBeInstanceOf(CheckerRejectedError);
		},
		LIVE_TIMEOUT_MS,
	);

	describe("overlapping previews", () => {
		const answers = ["\\frac{x^2}{2}", "2xy", "x+1", "\\sin(x)+\\cos(x)", "\\sqrt{x}", "x^{2}-1"];

		it(
			`settles ${answers.length} previews sent at once, each with its own read-back, none unavailable`,
			async () => {
				const settled = await Promise.allSettled(answers.map((latex) => previewOf(latex)));

				const outcomes = settled.map((outcome) =>
					outcome.status === "fulfilled" ? outcome.value.reading : (outcome.reason as Error).name,
				);
				expect(outcomes).toEqual(answers);
			},
			LIVE_TIMEOUT_MS,
		);

		it(
			"settles previews of readable and unreadable answers sent at once, each with its own outcome",
			async () => {
				const mixed = ["x+1", "x^", "2xy", "\\frac{1}{", "x^{2}"];

				const settled = await Promise.allSettled(mixed.map((latex) => previewOf(latex)));

				const outcomes = settled.map((outcome) =>
					outcome.status === "fulfilled" ? outcome.value.reading : (outcome.reason as Error).name,
				);
				expect(outcomes).toEqual(["x+1", "CheckerRejectedError", "2xy", "CheckerRejectedError", "x^{2}"]);
			},
			LIVE_TIMEOUT_MS,
		);
	});
});
