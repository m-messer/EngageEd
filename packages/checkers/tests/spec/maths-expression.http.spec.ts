import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CheckerRejectedError, CheckerUnavailableError } from "../../src/errors.js";
import { createMathsExpressionChecker } from "../../src/maths-expression.js";
import type { Checker, MathsExpressionCheckSettings } from "../../src/types.js";
import { MUED_VERSION, refusedUrl } from "../support/lambda-emulator.js";
import { type FakeMuEdServer, type MuEdReply, muEdReply, type RecordedRequest, startFakeMuEdServer } from "../support/mued-server.js";

/**
 * With the "http" transport, the maths expression adapter speaks µEd
 * straight to compareExpressions's `/evaluate` (ADR-012), as a deployment
 * behind an HTTP gateway serves it, instead of wrapping each call in a
 * Lambda proxy event for the emulator the bundled container runs. The calls
 * are the same: a preview reads each LaTeX reference back as SymPy, then the
 * LaTeX response is evaluated against it. The answers carry the real HTTP
 * status, so a 422 is a rejection and any other failure is unavailability.
 */

const settings: MathsExpressionCheckSettings = {};

/** What the fake backend reads LaTeX as, standing in for SymPy. */
const SYMPY_BY_LATEX: Record<string, string> = {
	"2x": "2*x",
	"x+x": "2*x",
	"3x": "3*x",
};

function isPreview(request: RecordedRequest): boolean {
	return request.muEd.preSubmissionFeedback?.enabled === true;
}

/** Answers as compareExpressions would over the table; LaTeX outside it does not parse. */
function tableBackend(request: RecordedRequest): MuEdReply {
	const expression = request.muEd.submission?.content?.expression ?? "";
	const sympy = SYMPY_BY_LATEX[expression];
	if (sympy === undefined) {
		return muEdReply(422, { title: "Unprocessable submission", message: "Failed to parse LaTeX expression", code: "VALIDATION_ERROR" });
	}
	if (isPreview(request)) {
		return muEdReply(200, [{ preSubmissionFeedback: { latex: expression, sympy } }]);
	}
	const correct = sympy === request.muEd.task?.referenceSolution?.expression;
	return muEdReply(200, [{ message: "", awardedPoints: correct ? 1 : 0, responseLatex: expression }]);
}

function freshSignal(): AbortSignal {
	return new AbortController().signal;
}

let server: FakeMuEdServer;
let checker: Checker<MathsExpressionCheckSettings>;

async function serve(handler: (request: RecordedRequest) => MuEdReply | "hang"): Promise<void> {
	server = await startFakeMuEdServer(handler);
	checker = createMathsExpressionChecker({ url: `${server.url}/`, transport: "http" });
}

beforeEach(async () => {
	await serve(tableBackend);
});

afterEach(async () => {
	await server.close();
});

describe("the request the adapter sends over the http transport", () => {
	it("posts each µEd request as JSON straight to /evaluate with the µEd version header", async () => {
		await checker.check({ references: ["2x"], response: "x+x", settings }, freshSignal());

		expect(server.requests).toHaveLength(2);
		for (const request of server.requests) {
			expect(request.method).toBe("POST");
			expect(request.path).toBe("/evaluate");
			expect(request.headers["content-type"]).toMatch(/^application\/json/);
			expect(request.headers["x-api-version"]).toBe(MUED_VERSION);
		}
	});

	it("reads the reference back as SymPy with a preview, then evaluates the response against it", async () => {
		await checker.check({ references: ["2x"], response: "x+x", settings }, freshSignal());

		const [preview, evaluation] = server.requests;
		expect(preview?.muEd).toMatchObject({
			submission: { type: "MATH", content: { expression: "2x" } },
			configuration: { params: { is_latex: true } },
			preSubmissionFeedback: { enabled: true },
		});
		expect(evaluation?.muEd).toMatchObject({
			submission: { type: "MATH", content: { expression: "x+x" } },
			task: { referenceSolution: { expression: "2*x" } },
			configuration: { params: { is_latex: true } },
		});
	});
});

describe("check and equivalent over the http transport", () => {
	it("is correct, with the read-back LaTeX, when compareExpressions awards the point", async () => {
		const result = await checker.check({ references: ["2x"], response: "x+x", settings }, freshSignal());

		expect(result).toEqual({ correct: true, responseLatex: "x+x" });
	});

	it("is incorrect when compareExpressions awards no point", async () => {
		const result = await checker.check({ references: ["3x"], response: "x+x", settings }, freshSignal());

		expect(result.correct).toBe(false);
	});

	it("finds two answers equivalent when compareExpressions does", async () => {
		await expect(checker.equivalent("x+x", "2x", settings, freshSignal())).resolves.toBe(true);
	});
});

describe("failures over the http transport", () => {
	it("is rejected when the LaTeX does not parse (422)", async () => {
		await expect(checker.check({ references: ["2x"], response: "\\frac{", settings }, freshSignal())).rejects.toBeInstanceOf(
			CheckerRejectedError,
		);
	});

	it("is unavailable when compareExpressions answers with another error status", async () => {
		await server.close();
		await serve(() => muEdReply(500, { title: "Internal error", message: "x+x", code: "INTERNAL" }));

		const outcome = checker.check({ references: ["2x"], response: "x+x", settings }, freshSignal());

		await expect(outcome).rejects.toBeInstanceOf(CheckerUnavailableError);
		await expect(outcome).rejects.not.toThrow(/x\+x/);
	});

	it("is unavailable when a gateway answers 504 with a body that is not µEd", async () => {
		await server.close();
		await serve(() => ({ status: 504, rawBody: "<html>Gateway Timeout</html>" }));

		await expect(checker.check({ references: ["2x"], response: "x+x", settings }, freshSignal())).rejects.toBeInstanceOf(
			CheckerUnavailableError,
		);
	});

	it("is unavailable when the body does not parse", async () => {
		await server.close();
		await serve(() => ({ status: 200, rawBody: "not json" }));

		await expect(checker.check({ references: ["2x"], response: "x+x", settings }, freshSignal())).rejects.toBeInstanceOf(
			CheckerUnavailableError,
		);
	});

	it("is unavailable when the connection is refused", async () => {
		const refused = createMathsExpressionChecker({ url: await refusedUrl(), transport: "http" });

		await expect(refused.check({ references: ["2x"], response: "x+x", settings }, freshSignal())).rejects.toBeInstanceOf(
			CheckerUnavailableError,
		);
	});

	it("stops a call the backend has not answered when the signal fires", async () => {
		await server.close();
		await serve(() => "hang");
		const controller = new AbortController();

		const outcome = checker.check({ references: ["2x"], response: "x+x", settings }, controller.signal);
		setTimeout(() => controller.abort(new Error("time limit")), 50);

		await expect(outcome).rejects.toThrow("time limit");
	});
});

/**
 * The preview (ADR-014) over the http transport is the same µEd preview
 * posted straight to `/evaluate`, answered with the real HTTP status.
 */
describe("preview over the http transport", () => {
	const READABLE = "\\frac{x^2}{2}+\\sin(x)";

	function previewOf(latex: string, signal: AbortSignal = freshSignal()) {
		if (checker.preview === undefined) {
			throw new Error("the maths expression adapter has no preview");
		}
		return checker.preview(latex, settings, signal);
	}

	/** Reads any LaTeX back unchanged, except `x^`, which does not parse. */
	function readingBackend(request: RecordedRequest): MuEdReply {
		const expression = request.muEd.submission?.content?.expression ?? "";
		if (expression.endsWith("^")) {
			return muEdReply(422, {
				title: "Unprocessable submission",
				message: `Failed to parse LaTeX expression: ${expression}`,
				code: "VALIDATION_ERROR",
			});
		}
		return muEdReply(200, [{ preSubmissionFeedback: { latex: expression, sympy: "x**2/2 + sin(x)" } }]);
	}

	beforeEach(async () => {
		await server.close();
		await serve(readingBackend);
	});

	it("posts one µEd preview as JSON straight to /evaluate with the µEd version header", async () => {
		await previewOf(READABLE);

		expect(server.requests).toHaveLength(1);
		const [request] = server.requests;
		expect(request?.method).toBe("POST");
		expect(request?.path).toBe("/evaluate");
		expect(request?.headers["x-api-version"]).toBe(MUED_VERSION);
		expect(request?.muEd.submission).toEqual({ type: "MATH", content: { expression: READABLE } });
		expect(request?.muEd.configuration?.params?.is_latex).toBe(true);
		expect(request?.muEd.preSubmissionFeedback?.enabled).toBe(true);
		expect(request?.muEd.task).toBeUndefined();
	});

	it("answers the LaTeX compareExpressions read back, and nothing else", async () => {
		await expect(previewOf(READABLE)).resolves.toEqual({ latex: READABLE });
	});

	it("is rejected when the LaTeX does not parse (422)", async () => {
		await expect(previewOf("x^")).rejects.toBeInstanceOf(CheckerRejectedError);
	});

	it("is unavailable when compareExpressions answers another error status", async () => {
		await server.close();
		await serve(() => muEdReply(500, { title: "Internal error", message: "x+x", code: "INTERNAL" }));

		const outcome = previewOf("x+x");

		await expect(outcome).rejects.toBeInstanceOf(CheckerUnavailableError);
		await expect(outcome).rejects.not.toThrow(/x\+x/);
	});

	it("is unavailable when a 200 answers without a string LaTeX", async () => {
		await server.close();
		await serve(() => muEdReply(200, [{ preSubmissionFeedback: { sympy: "x" } }]));

		await expect(previewOf("x")).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("is unavailable when the body does not parse", async () => {
		await server.close();
		await serve(() => ({ status: 200, rawBody: "not json" }));

		await expect(previewOf("x")).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("stops a call the backend has not answered when the signal fires", async () => {
		await server.close();
		await serve(() => "hang");
		const controller = new AbortController();

		const outcome = previewOf("x", controller.signal);
		setTimeout(() => controller.abort(new Error("time limit")), 50);

		await expect(outcome).rejects.toThrow("time limit");
	});
});
