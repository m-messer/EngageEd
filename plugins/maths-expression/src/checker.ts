import { type Checker, CheckerRejectedError, CheckerTimeoutError, CheckerUnavailableError, type CheckResult } from "@engageed/plugin-sdk/server";

/**
 * The maths expression adapter (ADR-012). It speaks µEd to Lambda Feedback's
 * compareExpressions over one of two transports. By default it goes through
 * the AWS Lambda runtime interface emulator the bundled container runs: each
 * call posts a Lambda proxy event for `/evaluate` whose body is a µEd
 * request, and the emulator answers HTTP 200 with the handler's proxy result,
 * the real status in `statusCode` and the µEd answer as a JSON string in
 * `body`. With the "http" transport, for a deployment behind an HTTP gateway,
 * it posts the µEd request straight to `/evaluate` and reads the µEd answer
 * with its real status.
 *
 * compareExpressions reads only the response as LaTeX; the reference must be
 * SymPy. So each LaTeX reference is first read back as SymPy with a preview
 * call, and the LaTeX response is then evaluated against that SymPy.
 *
 * A preview (ADR-014) is the same call for the student's LaTeX alone, and the
 * adapter answers only the LaTeX that comes back.
 *
 * Only a 422 means the input could not be read. Every message here is the
 * adapter's own: compareExpressions echoes answers into its errors.
 */

/** Where the Lambda emulator takes invocations. */
const INVOCATIONS_PATH = "/2015-03-31/functions/function/invocations";

/** The µEd version compareExpressions serves. */
const MUED_VERSION = "0.1.0";

/** The settings the maths expression checker takes: none beyond the references. */
export type MathsExpressionCheckSettings = Record<never, never>;

/** How the adapter reaches compareExpressions: through the bundled container's Lambda emulator, or µEd over plain HTTP. */
export const MATHS_EXPRESSION_TRANSPORTS = ["lambda-emulator", "http"] as const;

export type MathsExpressionTransport = (typeof MATHS_EXPRESSION_TRANSPORTS)[number];

/** How to build the maths expression adapter. */
export interface MathsExpressionCheckerOptions {
	/** The base URL of compareExpressions, from the app's configuration. */
	url: string;
	/** How to reach it; the Lambda emulator when left out. */
	transport?: MathsExpressionTransport;
	/** The fetch to call it with; the global one when left out. */
	fetch?: typeof fetch;
}

/** One evaluation's verdict, as compareExpressions gives it. */
interface Evaluation {
	correct: boolean;
	/** The response as compareExpressions read it back, as LaTeX. */
	canonical?: string;
}

/** The plain-text answer the Lambda runtime interface emulator gives when a call runs past its function timeout. */
const FUNCTION_TIMED_OUT = /^Task timed out after [\d.]+ seconds$/;

/** Builds the maths expression adapter over the compareExpressions container at the URL. */
export function createMathsExpressionChecker(options: MathsExpressionCheckerOptions): Checker<MathsExpressionCheckSettings> {
	const baseUrl = options.url.replace(/\/+$/, "");
	const fetchWith = options.fetch ?? fetch;

	/** Posts a JSON body and gives back the HTTP status and the body's text. */
	async function post(url: string, headers: Record<string, string>, body: string, signal: AbortSignal): Promise<{ status: number; text: string }> {
		try {
			const response = await fetchWith(url, {
				method: "POST",
				headers: { "Content-Type": "application/json", ...headers },
				body,
				signal,
			});
			return { status: response.status, text: await response.text() };
		} catch (error) {
			if (signal.aborted) {
				throw error;
			}
			throw new CheckerUnavailableError("compareExpressions could not be reached.");
		}
	}

	/** Reads a µEd answer from its real status and body. */
	function muEdAnswer(status: number, body: string): unknown {
		if (status === 422) {
			throw new CheckerRejectedError();
		}
		if (status < 200 || status > 299) {
			throw new CheckerUnavailableError(`compareExpressions answered ${status}.`);
		}
		const answer = parseJson(body);
		if (answer === undefined) {
			throw new CheckerUnavailableError("compareExpressions answered with a body that does not parse.");
		}
		return answer;
	}

	/** Sends one µEd request straight to `/evaluate` and gives back the µEd answer, parsed. */
	async function invokeOverHttp(muEd: unknown, signal: AbortSignal): Promise<unknown> {
		const { status, text } = await post(`${baseUrl}/evaluate`, { "X-Api-Version": MUED_VERSION }, JSON.stringify(muEd), signal);
		return muEdAnswer(status, text);
	}

	/** Sends one µEd request through the Lambda emulator and gives back the µEd answer, parsed. */
	async function invokeThroughEmulator(muEd: unknown, signal: AbortSignal): Promise<unknown> {
		const { status, text } = await post(
			`${baseUrl}${INVOCATIONS_PATH}`,
			{},
			JSON.stringify({
				rawPath: "/evaluate",
				headers: { "X-Api-Version": MUED_VERSION },
				body: JSON.stringify(muEd),
			}),
			signal,
		);
		if (status < 200 || status > 299) {
			throw new CheckerUnavailableError(`compareExpressions's emulator answered HTTP ${status}.`);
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
		return muEdAnswer(proxyResult.statusCode, proxyResult.body);
	}

	const invoke = options.transport === "http" ? invokeOverHttp : invokeThroughEmulator;

	/** Sends the µEd preview of a LaTeX answer and gives back its `preSubmissionFeedback`. */
	async function readBack(latex: string, signal: AbortSignal): Promise<Record<string, unknown>> {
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
		if (!isRecord(preview)) {
			throw new CheckerUnavailableError("compareExpressions answered a preview without its feedback.");
		}
		return preview;
	}

	/** Reads a LaTeX answer back as the SymPy compareExpressions takes as a reference. */
	async function toSympy(latex: string, signal: AbortSignal): Promise<string> {
		const preview = await readBack(latex, signal);
		if (typeof preview.sympy !== "string") {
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
			evaluation.canonical = first.responseLatex;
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
				readBack ??= evaluation.canonical;
				if (evaluation.correct) {
					return withReadBack({ correct: true }, evaluation.canonical ?? readBack);
				}
			}
			return withReadBack({ correct: false }, readBack);
		},
		async equivalent(first, second, _settings, signal) {
			return (await compare(first, second, signal)).correct;
		},
		async preview(latex, _settings, signal) {
			const preview = await readBack(latex, signal);
			if (typeof preview.latex !== "string") {
				throw new CheckerUnavailableError("compareExpressions answered a preview without its LaTeX reading.");
			}
			// Only the LaTeX is answered: the SymPy reading is not LaTeX and is not for students.
			return { reading: preview.latex };
		},
	};
}

function withReadBack(result: CheckResult, canonical: string | undefined): CheckResult {
	if (canonical !== undefined) {
		result.canonical = canonical;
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
