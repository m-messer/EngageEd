import { describe, expect, it } from "vitest";
import { CheckerRejectedError } from "../../src/errors.js";
import { createMathsExpressionChecker } from "../../src/maths-expression.js";
import type { MathsExpressionCheckSettings } from "../../src/types.js";
import { INVOCATIONS_PATH, MUED_VERSION } from "../support/lambda-emulator.js";

/**
 * The live contract test for the maths expression adapter, against the real
 * compareExpressions container (the image built from its `app/Dockerfile`
 * at the pinned commit). It runs when the container answers at
 * TEST_CHECKER_MATHS_EXPRESSION_URL (default http://127.0.0.1:8090), is
 * skipped when it does not, and fails instead under REQUIRE_TEST_SERVICES=1
 * (set by `npm run test:integration`).
 *
 * The image's own `/evaluate/health` runs its whole pytest suite and does
 * not finish within the emulator's function timeout, so this test, like the
 * reachability probe, proves the container answers with a cheap µEd call.
 */

const servicesRequired = process.env.REQUIRE_TEST_SERVICES === "1";
const baseUrl = (process.env.TEST_CHECKER_MATHS_EXPRESSION_URL ?? "http://127.0.0.1:8090").replace(/\/+$/, "");
const settings: MathsExpressionCheckSettings = {};
const LIVE_TIMEOUT_MS = 30_000;

/** Posts one Lambda proxy event to the emulator and gives back the proxy result. */
async function invoke(rawPath: string, muEd: unknown, signal: AbortSignal): Promise<Response> {
	return fetch(`${baseUrl}${INVOCATIONS_PATH}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ rawPath, headers: { "X-Api-Version": MUED_VERSION }, body: JSON.stringify(muEd) }),
		signal,
	});
}

function previewRequest(latex: string) {
	return {
		submission: { type: "MATH", content: { expression: latex } },
		configuration: { params: { is_latex: true } },
		preSubmissionFeedback: { enabled: true },
	};
}

async function checkerAnswers(): Promise<boolean> {
	try {
		const response = await invoke("/evaluate", previewRequest("1"), AbortSignal.timeout(5_000));
		return response.ok;
	} catch {
		return false;
	}
}

const reachable = await checkerAnswers();

function freshSignal(): AbortSignal {
	return AbortSignal.timeout(LIVE_TIMEOUT_MS);
}

describe.runIf(servicesRequired && !reachable)("compareExpressions (required)", () => {
	it("can reach the compareExpressions container", () => {
		expect.fail(`REQUIRE_TEST_SERVICES=1 but no compareExpressions answered at ${baseUrl}`);
	});
});

describe.skipIf(!reachable)("against the live compareExpressions container", () => {
	describe("the wire protocol the adapter relies on", () => {
		it(
			"answers a µEd preview at /evaluate with the version header and the LaTeX read back as SymPy",
			async () => {
				const response = await invoke("/evaluate", previewRequest("\\frac{x}{2}"), freshSignal());

				expect(response.status).toBe(200);
				const proxy = (await response.json()) as { statusCode: number; headers: Record<string, string>; body: string };
				expect(proxy.statusCode).toBe(200);
				expect(proxy.headers["X-Api-Version"]).toBe(MUED_VERSION);
				expect(JSON.parse(proxy.body)).toEqual([{ preSubmissionFeedback: { latex: "\\frac{x}{2}", sympy: "x/2" } }]);
			},
			LIVE_TIMEOUT_MS,
		);

		it(
			"evaluates a LaTeX response against a SymPy reference, awarding the point when they are equivalent",
			async () => {
				const response = await invoke(
					"/evaluate",
					{
						submission: { type: "MATH", content: { expression: "x+x" } },
						task: { referenceSolution: { expression: "2*x" } },
						configuration: { params: { is_latex: true } },
					},
					freshSignal(),
				);

				const proxy = (await response.json()) as { statusCode: number; body: string };
				expect(proxy.statusCode).toBe(200);
				const feedback = JSON.parse(proxy.body) as { awardedPoints: number; responseLatex: string | null }[];
				expect(feedback).toHaveLength(1);
				expect(feedback[0]).toMatchObject({ awardedPoints: 1, responseLatex: "x+x" });
			},
			LIVE_TIMEOUT_MS,
		);

		it(
			"answers 422 for a LaTeX response that does not parse",
			async () => {
				const response = await invoke(
					"/evaluate",
					{
						submission: { type: "MATH", content: { expression: "\\frac{" } },
						task: { referenceSolution: { expression: "2*x" } },
						configuration: { params: { is_latex: true } },
					},
					freshSignal(),
				);

				const proxy = (await response.json()) as { statusCode: number };
				expect(proxy.statusCode).toBe(422);
			},
			LIVE_TIMEOUT_MS,
		);
	});

	describe("the adapter", () => {
		const checker = createMathsExpressionChecker({ url: baseUrl });

		it(
			"marks x+x correct against 2x",
			async () => {
				const result = await checker.check({ references: ["2x"], response: "x+x", settings }, freshSignal());

				expect(result.correct).toBe(true);
			},
			LIVE_TIMEOUT_MS,
		);

		it(
			"marks 3x incorrect against 2x",
			async () => {
				const result = await checker.check({ references: ["2x"], response: "3x", settings }, freshSignal());

				expect(result.correct).toBe(false);
			},
			LIVE_TIMEOUT_MS,
		);

		it(
			"marks \\frac{1}{2}x correct against the LaTeX reference \\frac{x}{2}",
			async () => {
				const result = await checker.check(
					{ references: ["\\frac{x}{2}"], response: "\\frac{1}{2}x", settings },
					freshSignal(),
				);

				expect(result.correct).toBe(true);
			},
			LIVE_TIMEOUT_MS,
		);

		it(
			"marks a response correct when it matches the second of several references",
			async () => {
				const result = await checker.check(
					{ references: ["x^{2}", "2x+2"], response: "2(x+1)", settings },
					freshSignal(),
				);

				expect(result.correct).toBe(true);
			},
			LIVE_TIMEOUT_MS,
		);

		it(
			"says two equivalent answers are equivalent and two different ones are not",
			async () => {
				expect(await checker.equivalent("x+x", "2x", settings, freshSignal())).toBe(true);
				expect(await checker.equivalent("\\frac{x}{2}", "\\frac{1}{2}x", settings, freshSignal())).toBe(true);
				expect(await checker.equivalent("3x", "2x", settings, freshSignal())).toBe(false);
			},
			LIVE_TIMEOUT_MS,
		);

		it(
			"rejects a response whose LaTeX does not parse",
			async () => {
				await expect(
					checker.check({ references: ["2x"], response: "\\frac{", settings }, freshSignal()),
				).rejects.toBeInstanceOf(CheckerRejectedError);
			},
			LIVE_TIMEOUT_MS,
		);

		it(
			"rejects a reference whose LaTeX does not parse",
			async () => {
				await expect(checker.equivalent("2x", "\\frac{", settings, freshSignal())).rejects.toBeInstanceOf(
					CheckerRejectedError,
				);
			},
			LIVE_TIMEOUT_MS,
		);
	});
});
