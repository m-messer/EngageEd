import { CheckerRejectedError, CheckerTimeoutError, CheckerUnavailableError } from "./errors.js";
import type { Checker, CheckResult, MathsExpressionCheckSettings } from "./types.js";

/**
 * The maths expression adapter (ADR-012). It speaks to Lambda Feedback's
 * compareExpressions through the AWS Lambda runtime interface emulator its
 * image runs: each call posts a Lambda proxy event for `/evaluate` whose body
 * is a µEd request, and the emulator answers HTTP 200 with the handler's
 * proxy result, the real status in `statusCode` and the µEd answer as a JSON
 * string in `body`.
 *
 * compareExpressions reads only the response as LaTeX; the reference must be
 * SymPy. So each LaTeX reference is first read back as SymPy with a preview
 * call, and the LaTeX response is then evaluated against that SymPy.
 *
 * Only a 422 means the input could not be read. Every message here is the
 * adapter's own: compareExpressions echoes answers into its errors.
 */

/** Where the emulator takes invocations. */
const INVOCATIONS_PATH = "/2015-03-31/functions/function/invocations";

/** The µEd version compareExpressions serves. */
const MUED_VERSION = "0.1.0";

/** How to build the maths expression adapter. */
export interface MathsExpressionCheckerOptions {
	/** The base URL of the compareExpressions container, from the app's configuration. */
	url: string;
	/** The fetch to call it with; the global one when left out. */
	fetch?: typeof fetch;
}

/** One evaluation's verdict, as compareExpressions gives it. */
interface Evaluation {
	correct: boolean;
	responseLatex?: string;
}

/** The plain-text answer the Lambda runtime interface emulator gives when a call runs past its function timeout. */
const FUNCTION_TIMED_OUT = /^Task timed out after [\d.]+ seconds$/;

/** Builds the maths expression adapter over the compareExpressions container at the URL. */
export function createMathsExpressionChecker(options: MathsExpressionCheckerOptions): Checker<MathsExpressionCheckSettings> {
	const invocationsUrl = `${options.url.replace(/\/+$/, "")}${INVOCATIONS_PATH}`;
	const fetchWith = options.fetch ?? fetch;

	/** Sends one µEd request and gives back the µEd answer, parsed. */
	async function invoke(muEd: unknown, signal: AbortSignal): Promise<unknown> {
		let response: Response;
		let text: string;
		try {
			response = await fetchWith(invocationsUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					rawPath: "/evaluate",
					headers: { "X-Api-Version": MUED_VERSION },
					body: JSON.stringify(muEd),
				}),
				signal,
			});
			text = await response.text();
		} catch (error) {
			if (signal.aborted) {
				throw error;
			}
			throw new CheckerUnavailableError("compareExpressions could not be reached.");
		}
		if (!response.ok) {
			throw new CheckerUnavailableError(`compareExpressions's emulator answered HTTP ${response.status}.`);
		}
		if (FUNCTION_TIMED_OUT.test(text)) {
			// The emulator stopped a call that ran past its function timeout, which is below the caller's limit.
			throw new CheckerTimeoutError("compareExpressions's function timed out.");
		}
		const proxyResult = parseJson(text);
		if (!isRecord(proxyResult) || typeof proxyResult.statusCode !== "number" || typeof proxyResult.body !== "string") {
			// The emulator's own answers, such as a function timeout or crash, are not proxy results.
			throw new CheckerUnavailableError("compareExpressions answered without a proxy result.");
		}
		if (proxyResult.statusCode === 422) {
			throw new CheckerRejectedError();
		}
		if (proxyResult.statusCode < 200 || proxyResult.statusCode > 299) {
			throw new CheckerUnavailableError(`compareExpressions answered ${proxyResult.statusCode}.`);
		}
		const answer = parseJson(proxyResult.body);
		if (answer === undefined) {
			throw new CheckerUnavailableError("compareExpressions answered with a body that does not parse.");
		}
		return answer;
	}

	/** Reads a LaTeX answer back as the SymPy compareExpressions takes as a reference. */
	async function toSympy(latex: string, signal: AbortSignal): Promise<string> {
		const answer = await invoke(
			{
				submission: { type: "MATH", content: { expression: latex } },
				configuration: { params: { is_latex: true } },
				preSubmissionFeedback: { enabled: true },
			},
			signal,
		);
		const first = Array.isArray(answer) ? answer[0] : undefined;
		const preview = isRecord(first) ? first.preSubmissionFeedback : undefined;
		if (!isRecord(preview) || typeof preview.sympy !== "string") {
			throw new CheckerUnavailableError("compareExpressions answered a preview without its SymPy reading.");
		}
		return preview.sympy;
	}

	/** Evaluates a LaTeX response against a SymPy reference. */
	async function evaluate(response: string, referenceSympy: string, signal: AbortSignal): Promise<Evaluation> {
		const answer = await invoke(
			{
				submission: { type: "MATH", content: { expression: response } },
				task: { referenceSolution: { expression: referenceSympy } },
				configuration: { params: { is_latex: true } },
			},
			signal,
		);
		const first = Array.isArray(answer) ? answer[0] : undefined;
		if (!isRecord(first) || typeof first.awardedPoints !== "number") {
			throw new CheckerUnavailableError("compareExpressions answered an evaluation without a verdict.");
		}
		const evaluation: Evaluation = { correct: first.awardedPoints > 0 };
		if (typeof first.responseLatex === "string" && first.responseLatex !== "") {
			evaluation.responseLatex = first.responseLatex;
		}
		return evaluation;
	}

	/** Evaluates the response against one LaTeX answer. */
	async function compare(response: string, referenceLatex: string, signal: AbortSignal): Promise<Evaluation> {
		return evaluate(response, await toSympy(referenceLatex, signal), signal);
	}

	return {
		async check(request, signal) {
			let readBack: string | undefined;
			// One at a time: the first match settles it, and each container serves one call at once.
			for (const reference of request.references) {
				const evaluation = await compare(request.response, reference, signal);
				readBack ??= evaluation.responseLatex;
				if (evaluation.correct) {
					return withReadBack({ correct: true }, evaluation.responseLatex ?? readBack);
				}
			}
			return withReadBack({ correct: false }, readBack);
		},
		async equivalent(first, second, _settings, signal) {
			return (await compare(first, second, signal)).correct;
		},
	};
}

function withReadBack(result: CheckResult, responseLatex: string | undefined): CheckResult {
	if (responseLatex !== undefined) {
		result.responseLatex = responseLatex;
	}
	return result;
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return undefined;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
