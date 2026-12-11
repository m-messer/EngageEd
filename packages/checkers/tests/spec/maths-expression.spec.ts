import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CheckerRejectedError, CheckerTimeoutError, CheckerUnavailableError } from "../../src/errors.js";
import { createMathsExpressionChecker } from "../../src/maths-expression.js";
import type { Checker, MathsExpressionCheckSettings } from "../../src/types.js";
import {
	evaluationFeedback,
	type FakeLambdaEmulator,
	INVOCATIONS_PATH,
	isPreview,
	MUED_VERSION,
	muEdError,
	previewFeedback,
	proxyResult,
	type RecordedInvocation,
	refusedUrl,
	startFakeLambdaEmulator,
} from "../support/lambda-emulator.js";

/**
 * The maths expression adapter speaks to compareExpressions through the AWS
 * Lambda runtime interface emulator its image runs (ADR-012). These shapes
 * were recorded from the image built at compareExpressions 6f29fd3:
 *
 * Each call is a POST of a Lambda proxy event to the emulator's invocation
 * path, with `rawPath` "/evaluate", the header `X-Api-Version: 0.1.0` and a
 * µEd request as the JSON string `body`. The emulator answers HTTP 200 with
 * the handler's `{ statusCode, headers, body }`, its `body` a JSON string.
 *
 * compareExpressions reads only the student's response as LaTeX (the param
 * `is_latex`); the reference must be SymPy syntax, and a LaTeX reference
 * such as `\frac{x}{2}` fails with a 500 that echoes it. So the adapter
 * first reads each LaTeX reference back as SymPy with a preview call
 * (`preSubmissionFeedback.enabled`, answered with `{ latex, sympy }`), then
 * evaluates the LaTeX response against that SymPy with `is_latex` on,
 * answered with a feedback list whose `awardedPoints` is 1 when correct.
 * LaTeX that does not parse answers 422.
 */

const settings: MathsExpressionCheckSettings = {};

/** What the fake backend reads LaTeX as, standing in for SymPy. */
const SYMPY_BY_LATEX: Record<string, string> = {
	"2x": "2*x",
	"x+x": "2*x",
	"3x": "3*x",
	"\\frac{x}{2}": "x/2",
	"\\frac{1}{2}x": "x/2",
	"x^{2}": "x**2",
};

/**
 * Answers as compareExpressions would over the table: a preview reads the
 * LaTeX back as SymPy, an evaluation is correct when the response's SymPy
 * equals the reference, and LaTeX outside the table does not parse.
 */
function tableBackend(invocation: RecordedInvocation) {
	const expression = invocation.muEd.submission?.content?.expression ?? "";
	const sympy = SYMPY_BY_LATEX[expression];
	if (sympy === undefined) {
		return muEdError(422, "Unprocessable submission", "Failed to parse LaTeX expression", "VALIDATION_ERROR");
	}
	if (isPreview(invocation)) {
		return previewFeedback(expression, sympy);
	}
	const reference = invocation.muEd.task?.referenceSolution?.expression;
	return evaluationFeedback({ correct: sympy === reference, responseLatex: expression, responseSimplified: sympy });
}

function freshSignal(): AbortSignal {
	return new AbortController().signal;
}

let emulator: FakeLambdaEmulator;
let checker: Checker<MathsExpressionCheckSettings>;

beforeEach(async () => {
	emulator = await startFakeLambdaEmulator(tableBackend);
	checker = createMathsExpressionChecker({ url: emulator.url });
});

afterEach(async () => {
	await emulator.close();
});

function previews(): RecordedInvocation[] {
	return emulator.invocations.filter(isPreview);
}

function evaluations(): RecordedInvocation[] {
	return emulator.invocations.filter((invocation) => !isPreview(invocation));
}

describe("the request the maths expression adapter sends", () => {
	it("posts Lambda proxy events for µEd 0.1.0 at /evaluate to the emulator's invocation path", async () => {
		await checker.check({ references: ["2x"], response: "x+x", settings }, freshSignal());

		expect(emulator.invocations.length).toBeGreaterThan(0);
		for (const invocation of emulator.invocations) {
			expect(invocation.method).toBe("POST");
			expect(invocation.path).toBe(INVOCATIONS_PATH);
			expect(invocation.event.rawPath).toBe("/evaluate");
			expect(invocation.event.headers?.["X-Api-Version"]).toBe(MUED_VERSION);
			expect(typeof invocation.event.body).toBe("string");
		}
	});

	it("reads the LaTeX reference back as SymPy with a preview that has LaTeX parsing on", async () => {
		await checker.check({ references: ["\\frac{x}{2}"], response: "\\frac{1}{2}x", settings }, freshSignal());

		expect(previews().map((invocation) => invocation.muEd)).toContainEqual(
			expect.objectContaining({
				submission: { type: "MATH", content: { expression: "\\frac{x}{2}" } },
				configuration: expect.objectContaining({ params: expect.objectContaining({ is_latex: true }) }),
				preSubmissionFeedback: expect.objectContaining({ enabled: true }),
			}),
		);
	});

	it("evaluates the LaTeX response against the reference's SymPy with LaTeX parsing on", async () => {
		await checker.check({ references: ["\\frac{x}{2}"], response: "\\frac{1}{2}x", settings }, freshSignal());

		const sent = evaluations();
		expect(sent).toHaveLength(1);
		expect(sent[0]?.muEd).toMatchObject({
			submission: { type: "MATH", content: { expression: "\\frac{1}{2}x" } },
			task: { referenceSolution: { expression: "x/2" } },
			configuration: { params: { is_latex: true } },
		});
		expect(sent[0]?.muEd.preSubmissionFeedback?.enabled ?? false).toBe(false);
	});
});

describe("check", () => {
	it("is correct when compareExpressions awards the point", async () => {
		const result = await checker.check({ references: ["2x"], response: "x+x", settings }, freshSignal());

		expect(result.correct).toBe(true);
	});

	it("is incorrect when compareExpressions awards no point", async () => {
		const result = await checker.check({ references: ["2x"], response: "3x", settings }, freshSignal());

		expect(result.correct).toBe(false);
	});

	it("gives the response as compareExpressions read it back, as LaTeX", async () => {
		emulator.answerWith((invocation) =>
			isPreview(invocation)
				? previewFeedback("2x", "2*x")
				: evaluationFeedback({ correct: true, responseLatex: "x + x", responseSimplified: "2*x" }),
		);

		const result = await checker.check({ references: ["2x"], response: "x+x", settings }, freshSignal());

		expect(result).toEqual({ correct: true, responseLatex: "x + x" });
	});

	it("leaves the read-back LaTeX out when compareExpressions gives none", async () => {
		emulator.answerWith((invocation) =>
			isPreview(invocation) ? previewFeedback("2x", "2*x") : evaluationFeedback({ correct: false, responseLatex: null }),
		);

		const result = await checker.check({ references: ["2x"], response: "3x", settings }, freshSignal());

		expect(result).toEqual({ correct: false });
		expect("responseLatex" in result).toBe(false);
	});

	it("is correct when the response matches any one of several references", async () => {
		const result = await checker.check(
			{ references: ["x^{2}", "\\frac{x}{2}"], response: "\\frac{1}{2}x", settings },
			freshSignal(),
		);

		expect(result.correct).toBe(true);
		expect(evaluations().map((invocation) => invocation.muEd.task?.referenceSolution?.expression)).toContain("x/2");
	});

	it("is incorrect when the response matches none of several references", async () => {
		const result = await checker.check({ references: ["x^{2}", "2x"], response: "3x", settings }, freshSignal());

		expect(result.correct).toBe(false);
		const compared = evaluations().map((invocation) => invocation.muEd.task?.referenceSolution?.expression);
		expect(compared).toEqual(expect.arrayContaining(["x**2", "2*x"]));
	});
});

describe("equivalent", () => {
	it("sends the second answer as the reference, read back as SymPy, and the first as the response", async () => {
		const same = await checker.equivalent("x+x", "2x", settings, freshSignal());

		expect(same).toBe(true);
		expect(previews().map((invocation) => invocation.muEd.submission?.content?.expression)).toContain("2x");
		const sent = evaluations();
		expect(sent).toHaveLength(1);
		expect(sent[0]?.muEd).toMatchObject({
			submission: { type: "MATH", content: { expression: "x+x" } },
			task: { referenceSolution: { expression: "2*x" } },
			configuration: { params: { is_latex: true } },
		});
	});

	it("is false when compareExpressions finds the answers different", async () => {
		const same = await checker.equivalent("3x", "2x", settings, freshSignal());

		expect(same).toBe(false);
	});
});

describe("the abort signal", () => {
	it("is passed to every fetch the adapter makes", async () => {
		const signals: (AbortSignal | null | undefined)[] = [];
		const recordingFetch: typeof fetch = (input, init) => {
			signals.push(init?.signal);
			return fetch(input, init);
		};
		const recordingChecker = createMathsExpressionChecker({ url: emulator.url, fetch: recordingFetch });
		const controller = new AbortController();

		await recordingChecker.check({ references: ["2x"], response: "x+x", settings }, controller.signal);

		expect(signals.length).toBeGreaterThan(0);
		for (const signal of signals) {
			expect(signal).toBe(controller.signal);
		}
	});

	it("stops a call the backend has not answered and rejects", async () => {
		emulator.answerWith(() => "hang");
		const controller = new AbortController();

		const pending = checker.check({ references: ["2x"], response: "x+x", settings }, controller.signal);
		setTimeout(() => controller.abort(), 20);

		await expect(pending).rejects.toBeDefined();
	});

	it("rejects at once when the signal has already fired", async () => {
		const controller = new AbortController();
		controller.abort();

		await expect(checker.equivalent("x+x", "2x", settings, controller.signal)).rejects.toBeDefined();
	});
});

describe("failures", () => {
	it("is rejected when the response's LaTeX does not parse (422)", async () => {
		await expect(
			checker.check({ references: ["2x"], response: "\\frac{", settings }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerRejectedError);
	});

	it("is rejected when a reference's LaTeX does not parse (422 on its preview)", async () => {
		await expect(
			checker.check({ references: ["\\frac{"], response: "2x", settings }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerRejectedError);
	});

	it("is rejected when equivalent is given LaTeX that does not parse", async () => {
		await expect(checker.equivalent("2x", "\\frac{", settings, freshSignal())).rejects.toBeInstanceOf(
			CheckerRejectedError,
		);
	});

	it.each([
		["a malformed request (400)", 400, "Bad request", "Failed to validate body against the evaluation schema.", "VALIDATION_ERROR"],
		["an unsupported µEd version (406)", 406, "API version not supported", "The requested API version is not supported.", "VERSION_NOT_SUPPORTED"],
		["an internal error (500)", 500, "Internal server error", "Evaluation failed.", "INTERNAL_ERROR"],
		["a command it does not implement (501)", 501, "Not implemented", "Unknown command.", "NOT_IMPLEMENTED"],
	])("is unavailable when compareExpressions answers %s", async (_label, statusCode, title, message, code) => {
		emulator.answerWith(() => muEdError(statusCode, title, message, code));

		await expect(
			checker.check({ references: ["2x"], response: "x+x", settings }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("is unavailable when the evaluation fails after the reference was read", async () => {
		emulator.answerWith((invocation) =>
			isPreview(invocation)
				? previewFeedback("2x", "2*x")
				: muEdError(500, "Internal server error", "Evaluation failed.", "INTERNAL_ERROR"),
		);

		await expect(checker.equivalent("x+x", "2x", settings, freshSignal())).rejects.toBeInstanceOf(
			CheckerUnavailableError,
		);
	});

	it("is unavailable when the emulator itself answers with an error status", async () => {
		emulator.answerWith(() => ({ httpStatus: 502, rawBody: "Bad Gateway" }));

		await expect(
			checker.check({ references: ["2x"], response: "x+x", settings }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("times out when the emulator's function timed out (HTTP 200, plain-text body)", async () => {
		// What the real emulator sends when the function runs past its timeout,
		// which the stack sets below the caller's own limit (ADR-012).
		emulator.answerWith(() => ({ rawBody: "Task timed out after 4.00 seconds" }));

		await expect(
			checker.check({ references: ["2x"], response: "x+x", settings }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerTimeoutError);
	});

	it("is unavailable when the function crashed and the emulator answers with a Lambda error object", async () => {
		emulator.answerWith(() => ({
			rawBody: JSON.stringify({ errorMessage: "Runtime exited", errorType: "Runtime.ExitError" }),
		}));

		await expect(
			checker.check({ references: ["2x"], response: "x+x", settings }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("is unavailable when the proxy result's body is not JSON", async () => {
		emulator.answerWith(() => ({
			rawBody: JSON.stringify({ statusCode: 200, headers: {}, body: "not json", isBase64Encoded: false }),
		}));

		await expect(
			checker.check({ references: ["2x"], response: "x+x", settings }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("is unavailable when an evaluation answers without a verdict", async () => {
		emulator.answerWith((invocation) =>
			isPreview(invocation) ? previewFeedback("2x", "2*x") : proxyResult(200, [{ message: "" }]),
		);

		await expect(
			checker.check({ references: ["2x"], response: "x+x", settings }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("is unavailable when an evaluation answers with an empty feedback list", async () => {
		emulator.answerWith((invocation) => (isPreview(invocation) ? previewFeedback("2x", "2*x") : proxyResult(200, [])));

		await expect(checker.equivalent("x+x", "2x", settings, freshSignal())).rejects.toBeInstanceOf(
			CheckerUnavailableError,
		);
	});

	it("is unavailable when a preview answers without the SymPy reading", async () => {
		emulator.answerWith((invocation) =>
			isPreview(invocation)
				? proxyResult(200, [{ preSubmissionFeedback: { latex: "2x" } }])
				: evaluationFeedback({ correct: true }),
		);

		await expect(
			checker.check({ references: ["2x"], response: "x+x", settings }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("is unavailable when the connection is refused", async () => {
		const unreachable = createMathsExpressionChecker({ url: await refusedUrl() });

		await expect(
			unreachable.check({ references: ["2x"], response: "x+x", settings }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerUnavailableError);
	});
});

describe("error messages", () => {
	const SECRET_RESPONSE = "\\sqrt{secretresponse";
	const SECRET_REFERENCE = "\\frac{secretreference}";

	/** Echoes whatever it was sent into its error message, as the real image does. */
	function echoingBackend(statusCode: number) {
		return (invocation: RecordedInvocation) =>
			muEdError(
				statusCode,
				statusCode === 422 ? "Unprocessable submission" : "Internal server error",
				`Failed to parse LaTeX expression: ${invocation.muEd.submission?.content?.expression ?? ""} against ${
					invocation.muEd.task?.referenceSolution?.expression ?? ""
				}`,
				statusCode === 422 ? "VALIDATION_ERROR" : "INTERNAL_ERROR",
			);
	}

	it.each([422, 500])("never contain the answers when compareExpressions echoes them (%i)", async (statusCode) => {
		emulator.answerWith(echoingBackend(statusCode));

		const error = await checker
			.check({ references: [SECRET_REFERENCE], response: SECRET_RESPONSE, settings }, freshSignal())
			.then(
				() => undefined,
				(rejection: unknown) => rejection,
			);

		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		expect(message).not.toContain("secretresponse");
		expect(message).not.toContain("secretreference");
	});

	it("never contain the answers given to equivalent", async () => {
		emulator.answerWith(echoingBackend(422));

		const error = await checker.equivalent(SECRET_RESPONSE, SECRET_REFERENCE, settings, freshSignal()).then(
			() => undefined,
			(rejection: unknown) => rejection,
		);

		expect(error).toBeInstanceOf(CheckerRejectedError);
		const message = (error as Error).message;
		expect(message).not.toContain("secretresponse");
		expect(message).not.toContain("secretreference");
	});
});

/**
 * A preview (ADR-014) is the same µEd preview the adapter already sends for a
 * reference: the student's LaTeX is read with `is_latex` on and
 * `preSubmissionFeedback` enabled, and compareExpressions answers
 * `{ latex, sympy }`. The adapter gives back only the LaTeX, since SymPy is
 * not LaTeX. Recorded: `\frac{x^2}{2}+\sin(x)` is answered
 * `[{"preSubmissionFeedback": {"latex": "\\frac{x^2}{2}+\\sin(x)", "sympy": "x**2/2 + sin(x)"}}]`,
 * and `x^` is a 422 "Failed to parse LaTeX expression: x^".
 */
describe("preview", () => {
	const READABLE = "\\frac{x^2}{2}+\\sin(x)";

	/** Reads any LaTeX back unchanged, except `x^`, which does not parse and is echoed in the error as the real image does. */
	function readingBackend(invocation: RecordedInvocation) {
		const expression = invocation.muEd.submission?.content?.expression ?? "";
		if (expression.endsWith("^")) {
			return muEdError(422, "Unprocessable submission", `Failed to parse LaTeX expression: ${expression}`, "VALIDATION_ERROR");
		}
		return previewFeedback(expression, "x**2/2 + sin(x)");
	}

	/** Settles a promise into its rejection, or undefined when it resolves. */
	function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
		return promise.then(
			() => undefined,
			(rejection: unknown) => rejection,
		);
	}

	function previewThrough(adapter: Checker<MathsExpressionCheckSettings>, latex: string, signal: AbortSignal) {
		if (adapter.preview === undefined) {
			throw new Error("the maths expression adapter has no preview");
		}
		return adapter.preview(latex, settings, signal);
	}

	function previewOf(latex: string) {
		return previewThrough(checker, latex, freshSignal());
	}

	beforeEach(() => {
		emulator.answerWith(readingBackend);
	});

	it("sends one µEd preview of the student's LaTeX, with LaTeX parsing on, and no reference", async () => {
		await previewOf(READABLE);

		expect(emulator.invocations).toHaveLength(1);
		const [invocation] = emulator.invocations;
		expect(invocation?.method).toBe("POST");
		expect(invocation?.path).toBe(INVOCATIONS_PATH);
		expect(invocation?.event.rawPath).toBe("/evaluate");
		expect(invocation?.event.headers?.["X-Api-Version"]).toBe(MUED_VERSION);
		expect(invocation?.muEd.submission).toEqual({ type: "MATH", content: { expression: READABLE } });
		expect(invocation?.muEd.configuration?.params?.is_latex).toBe(true);
		expect(invocation?.muEd.preSubmissionFeedback?.enabled).toBe(true);
		expect(invocation?.muEd.task).toBeUndefined();
	});

	it("answers the LaTeX compareExpressions read back, and nothing else", async () => {
		const result = await previewOf(READABLE);

		expect(result).toEqual({ latex: READABLE });
	});

	it("answers the LaTeX it is given back, not the SymPy reading", async () => {
		emulator.answerWith(() => previewFeedback("2xy", "2*x*y"));

		const result = await previewOf("2xy");

		expect(result).toEqual({ latex: "2xy" });
	});

	it("answers from the first element of the µEd answer", async () => {
		emulator.answerWith(() =>
			proxyResult(200, [
				{ preSubmissionFeedback: { latex: "first", sympy: "first" } },
				{ preSubmissionFeedback: { latex: "second", sympy: "second" } },
			]),
		);

		await expect(previewOf("x")).resolves.toEqual({ latex: "first" });
	});

	it("is rejected when the LaTeX does not parse (422)", async () => {
		await expect(previewOf("x^")).rejects.toBeInstanceOf(CheckerRejectedError);
	});

	it.each([
		["a malformed request (400)", 400, "Bad request", "Failed to validate body against the evaluation schema.", "VALIDATION_ERROR"],
		["an unsupported µEd version (406)", 406, "API version not supported", "The requested API version is not supported.", "VERSION_NOT_SUPPORTED"],
		["an internal error (500)", 500, "Internal server error", "Evaluation failed.", "INTERNAL_ERROR"],
	])("is unavailable when compareExpressions answers %s", async (_label, statusCode, title, message, code) => {
		emulator.answerWith(() => muEdError(statusCode, title, message, code));

		await expect(previewOf("x")).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it.each([
		["without a preSubmissionFeedback", [{ message: "" }]],
		["with a preSubmissionFeedback that has no LaTeX", [{ preSubmissionFeedback: { sympy: "x" } }]],
		["with a LaTeX that is not a string", [{ preSubmissionFeedback: { latex: 2, sympy: "x" } }]],
		["with an empty list", []],
	])("is unavailable when a 200 answers %s", async (_label, answer) => {
		emulator.answerWith(() => proxyResult(200, answer));

		await expect(previewOf("x")).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("is unavailable when the proxy result's body is not JSON", async () => {
		emulator.answerWith(() => ({
			rawBody: JSON.stringify({ statusCode: 200, headers: {}, body: "not json", isBase64Encoded: false }),
		}));

		await expect(previewOf("x")).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("is unavailable when the emulator itself answers with an error status", async () => {
		emulator.answerWith(() => ({ httpStatus: 502, rawBody: "Bad Gateway" }));

		await expect(previewOf("x")).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("times out when the emulator's function timed out (HTTP 200, plain-text body)", async () => {
		emulator.answerWith(() => ({ rawBody: "Task timed out after 3.00 seconds" }));

		await expect(previewOf("x")).rejects.toBeInstanceOf(CheckerTimeoutError);
	});

	it("is unavailable when the connection is refused", async () => {
		const unreachable = createMathsExpressionChecker({ url: await refusedUrl() });

		await expect(previewThrough(unreachable, "x", freshSignal())).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("passes the abort signal to its fetch", async () => {
		const signals: (AbortSignal | null | undefined)[] = [];
		const recordingFetch: typeof fetch = (input, init) => {
			signals.push(init?.signal);
			return fetch(input, init);
		};
		const recordingChecker = createMathsExpressionChecker({ url: emulator.url, fetch: recordingFetch });
		const controller = new AbortController();

		await previewThrough(recordingChecker, "x", controller.signal);

		expect(signals).toEqual([controller.signal]);
	});

	it("stops a call the backend has not answered when the signal fires", async () => {
		emulator.answerWith(() => "hang");
		const controller = new AbortController();

		const pending = previewThrough(checker, "x", controller.signal);
		setTimeout(() => controller.abort(), 20);

		await expect(pending).rejects.toBeDefined();
	});

	it("rejects at once when the signal has already fired", async () => {
		await expect(previewThrough(checker, "x", AbortSignal.abort())).rejects.toBeDefined();
	});

	it.each([422, 500])("never puts the answer in an error when compareExpressions echoes it (%i)", async (statusCode) => {
		emulator.answerWith((invocation) =>
			muEdError(
				statusCode,
				"Failed",
				`Failed to parse LaTeX expression: ${invocation.muEd.submission?.content?.expression ?? ""}`,
				"VALIDATION_ERROR",
			),
		);

		const error = await rejectionOf(previewOf("\\sqrt{secretresponse"));

		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).not.toContain("secretresponse");
	});
});
