import { type Checker, CheckerRejectedError, CheckerUnavailableError } from "@engageed/plugin-sdk/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PREVIEW_LATEX_MAX_LENGTH } from "@engageed/plugin-sdk";
import { STACK_ANSWER_TESTS, type StackAnswerTest } from "../../src/schemas.js";
import { createStackChecker, type StackCheckSettings } from "../../src/checker.js";
import { refusedUrl } from "../support/refused-url.js";
import {
	type FakeStackApi,
	gradedReply,
	invalidButReadValidationReply,
	invalidTeacherAnswerReply,
	processingErrorReply,
	readableValidationReply,
	readStackDefinition,
	type RecordedStackRequest,
	stackError,
	type StackDefinition,
	startFakeStackApi,
	ungradableReply,
	unreadableValidationReply,
	validationReply,
} from "../support/stack-api.js";

/**
 * The STACK adapter speaks to the STACK API (ADR-012). These shapes were
 * recorded from stackmaths/stackapi:2026101500-1 on
 * mathinstitut/goemaxima:2026101500-1.2.1:
 *
 * Each call is a POST of JSON to `/grade` with `questionDefinition`, a
 * Moodle XML `<quiz>` holding one `<question type="stack">`, and `answers`,
 * `{ ans1: "<Maxima>" }`. The question has one algebraic input `ans1` whose
 * teacher answer is `ta1`, set in the question variables (`ta1: <Maxima>;`),
 * and one potential response tree `prt1` whose node 0 runs the chosen
 * answer test on `ans1` against `ta1`. Question simplification is off, so
 * the teacher answer keeps the form it was written in (EqualComAss would
 * otherwise mark `x+x` wrong against itself), and floats are allowed, so a
 * decimal answer is read. FacForm takes the variable to factor in as its
 * test option. Expanded only checks the form, not the value (STACK marks
 * `x^2+2*x+2` expanded against a teacher answer `x^2+2*x+1`), so its tree
 * runs AlgEquiv first and Expanded only on an equivalent answer.
 *
 * `/grade` answers 200 with `isgradable: true` and `prtresults.prt1.score`
 * 1 (passes) or 0 (fails), or 200 with `isgradable: false` when it cannot
 * read the answer (or the teacher answer evaluates to nonsense, such as
 * `1/0`). A teacher answer that does not parse is a 500 whose `message`
 * starts "Error(s) in question-variables" and echoes it; Maxima being away
 * is a 500 "An Error occured while processing the question".
 */

/** The Maxima the converter gives for the LaTeX these tests send. */
const MAXIMA = {
	"2x": "2*x",
	"x+x": "x+x",
	"3x": "3*x",
	"x^{2}-1": "x^(2)-1",
	"(x-1)(x+1)": "(x-1)*(x+1)",
} as const;

function freshSignal(): AbortSignal {
	return new AbortController().signal;
}

function settingsFor(answerTest: StackAnswerTest): StackCheckSettings {
	return { answerTest };
}

const algEquiv = settingsFor("AlgEquiv");

/** Marks an answer correct when its Maxima is one the table pairs with the teacher answer. */
const EQUIVALENT_MAXIMA: string[][] = [
	["2*x", "x+x"],
	["x^(2)-1", "(x-1)*(x+1)"],
];

function tableBackend(request: RecordedStackRequest) {
	const definition = readStackDefinition(request.body?.questionDefinition ?? "");
	const answer = request.body?.answers?.ans1 ?? "";
	const teacher = definition.teacherAnswer ?? "";
	const same =
		answer === teacher || EQUIVALENT_MAXIMA.some((maxima) => maxima.includes(answer) && maxima.includes(teacher));
	return gradedReply(same ? 1 : 0);
}

let api: FakeStackApi;
let checker: Checker<StackCheckSettings>;

beforeEach(async () => {
	api = await startFakeStackApi(tableBackend);
	checker = createStackChecker({ url: api.url });
});

afterEach(async () => {
	await api.close();
});

function definitionSent(index = 0): StackDefinition {
	return readStackDefinition(api.requests[index]?.body?.questionDefinition ?? "");
}

function answerTestsSent(index = 0): (string | undefined)[] {
	return definitionSent(index).prts.flatMap((prt) => prt.nodes.map((node) => node.answerTest));
}

/** Settles a promise into its rejection, or undefined when it resolves. */
function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => undefined,
		(rejection: unknown) => rejection,
	);
}

describe("the request the STACK adapter sends", () => {
	it("posts JSON to /grade on the STACK API", async () => {
		await checker.check({ references: ["2x"], response: "x+x", settings: algEquiv }, freshSignal());

		expect(api.requests).toHaveLength(1);
		expect(api.requests[0]?.method).toBe("POST");
		expect(api.requests[0]?.path).toBe("/grade");
		expect(api.requests[0]?.contentType).toMatch(/^application\/json/);
	});

	it("finds /grade under a base URL given with a trailing slash", async () => {
		const slashed = createStackChecker({ url: `${api.url}/` });

		await slashed.check({ references: ["2x"], response: "x+x", settings: algEquiv }, freshSignal());

		expect(api.requests[0]?.path).toBe("/grade");
	});

	it("sends the student's answer as Maxima, as the only answer, for the input ans1", async () => {
		await checker.check({ references: ["2x"], response: "3x", settings: algEquiv }, freshSignal());

		expect(api.requests[0]?.body?.answers).toEqual({ ans1: MAXIMA["3x"] });
	});

	it("sends one STACK question with one algebraic input ans1 whose teacher answer is ta1", async () => {
		await checker.check({ references: ["2x"], response: "x+x", settings: algEquiv }, freshSignal());

		const definition = definitionSent();
		expect(definition.questionCount).toBe(1);
		expect(definition.questionType).toBe("io.github.m-messer.engageed.stack");
		expect(definition.inputs).toHaveLength(1);
		expect(definition.inputs[0]).toMatchObject({ name: "ans1", type: "algebraic", tans: "ta1" });
	});

	it("sets ta1 to the teacher answer as Maxima in the question variables", async () => {
		await checker.check({ references: ["x^{2}-1"], response: "(x-1)(x+1)", settings: algEquiv }, freshSignal());

		expect(definitionSent().teacherAnswer).toMatch(/^\(?x\^\(2\)-1\)?$/);
	});

	it("turns question simplification off, so the teacher answer keeps its form", async () => {
		await checker.check({ references: ["x+x"], response: "x+x", settings: settingsFor("EqualComAss") }, freshSignal());

		expect(definitionSent().questionSimplify).toBe("0");
	});

	it("allows floats in the answer, so a decimal is read rather than refused", async () => {
		await checker.check({ references: ["2x"], response: "x+x", settings: algEquiv }, freshSignal());

		expect(definitionSent().inputs[0]?.forbidFloat).toBe("0");
	});

	it("compares ans1 with ta1 in every node of one response tree, prt1", async () => {
		for (const answerTest of STACK_ANSWER_TESTS) {
			await checker.check({ references: ["2x"], response: "x+x", settings: settingsFor(answerTest) }, freshSignal());
		}

		expect(api.requests).toHaveLength(STACK_ANSWER_TESTS.length);
		for (let index = 0; index < STACK_ANSWER_TESTS.length; index += 1) {
			const { prts } = definitionSent(index);
			expect(prts).toHaveLength(1);
			expect(prts[0]?.name).toBe("prt1");
			expect(prts[0]?.nodes.length).toBeGreaterThan(0);
			for (const node of prts[0]?.nodes ?? []) {
				expect(node).toMatchObject({ sans: "ans1", tans: "ta1" });
			}
		}
	});

	it.each([
		["AlgEquiv", ["AlgEquiv"]],
		["EqualComAss", ["EqualComAss"]],
		["FacForm", ["FacForm"]],
		["Expanded", ["AlgEquiv", "Expanded"]],
	] as const)("runs the answer test %s as %j", async (answerTest, nodes) => {
		await checker.check({ references: ["2x"], response: "x+x", settings: settingsFor(answerTest) }, freshSignal());

		expect(answerTestsSent()).toEqual(nodes);
	});

	it("gives FacForm the variable to factor in as its test option", async () => {
		await checker.check(
			{ references: ["x^{2}-1"], response: "(x-1)(x+1)", settings: settingsFor("FacForm") },
			freshSignal(),
		);

		const node = definitionSent().prts[0]?.nodes[0];
		expect(node?.answerTest).toBe("FacForm");
		expect(node?.testOptions.trim()).not.toBe("");
	});
});

describe("check", () => {
	it("is correct, with no LaTeX read back, when the tree scores 1", async () => {
		const result = await checker.check({ references: ["2x"], response: "x+x", settings: algEquiv }, freshSignal());

		expect(result).toEqual({ correct: true });
	});

	it("is incorrect when the tree scores 0", async () => {
		const result = await checker.check({ references: ["2x"], response: "3x", settings: algEquiv }, freshSignal());

		expect(result).toEqual({ correct: false });
	});

	it.each(STACK_ANSWER_TESTS)("follows the tree's score under %s", async (answerTest) => {
		api.answerWith(() => gradedReply(0, ["ATSomething_false.", "prt1-0-F"]));

		const result = await checker.check(
			{ references: ["2x"], response: "x+x", settings: settingsFor(answerTest) },
			freshSignal(),
		);

		expect(result.correct).toBe(false);
	});

	it("is correct when the response passes against the second of several references", async () => {
		const result = await checker.check(
			{ references: ["3x", "2x"], response: "x+x", settings: algEquiv },
			freshSignal(),
		);

		expect(result.correct).toBe(true);
		expect(api.requests.map((request) => readStackDefinition(request.body?.questionDefinition ?? "").teacherAnswer)).toEqual([
			MAXIMA["3x"],
			MAXIMA["2x"],
		]);
	});

	it("is incorrect when the response passes against none of several references", async () => {
		const result = await checker.check(
			{ references: ["3x", "x^{2}-1"], response: "x+x", settings: algEquiv },
			freshSignal(),
		);

		expect(result.correct).toBe(false);
	});
});

describe("equivalent", () => {
	it("grades the first answer with the second as the teacher answer", async () => {
		const same = await checker.equivalent("x+x", "2x", algEquiv, freshSignal());

		expect(same).toBe(true);
		expect(api.requests).toHaveLength(1);
		expect(api.requests[0]?.body?.answers).toEqual({ ans1: MAXIMA["x+x"] });
		expect(definitionSent().teacherAnswer).toMatch(/^\(?2\*x\)?$/);
	});

	it.each(STACK_ANSWER_TESTS)(
		"compares by algebraic equivalence alone whatever the question's answer test (%s)",
		async (answerTest) => {
			await checker.equivalent("x+x", "2x", settingsFor(answerTest), freshSignal());

			expect(answerTestsSent()).toEqual(["AlgEquiv"]);
		},
	);

	it("is false when the tree scores 0", async () => {
		const same = await checker.equivalent("3x", "2x", algEquiv, freshSignal());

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
		const recordingChecker = createStackChecker({ url: api.url, fetch: recordingFetch });
		const controller = new AbortController();

		await recordingChecker.check({ references: ["2x"], response: "x+x", settings: algEquiv }, controller.signal);
		await recordingChecker.equivalent("x+x", "2x", algEquiv, controller.signal);

		expect(signals).toHaveLength(2);
		for (const signal of signals) {
			expect(signal).toBe(controller.signal);
		}
	});

	it("stops a call STACK has not answered and rejects", async () => {
		api.answerWith(() => "hang");
		const controller = new AbortController();

		const pending = checker.check({ references: ["2x"], response: "x+x", settings: algEquiv }, controller.signal);
		setTimeout(() => controller.abort(), 20);

		await expect(pending).rejects.toBeDefined();
	});

	it("rejects at once when the signal has already fired", async () => {
		const controller = new AbortController();
		controller.abort();

		await expect(checker.equivalent("x+x", "2x", algEquiv, controller.signal)).rejects.toBeDefined();
	});
});

describe("failures", () => {
	it("is rejected when STACK cannot grade the student's answer (isgradable false)", async () => {
		api.answerWith(() => ungradableReply());

		await expect(
			checker.check({ references: ["2x"], response: "x+x", settings: algEquiv }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerRejectedError);
	});

	it("is rejected when equivalent is given answers STACK cannot grade", async () => {
		api.answerWith(() => ungradableReply());

		await expect(checker.equivalent("x+x", "2x", algEquiv, freshSignal())).rejects.toBeInstanceOf(
			CheckerRejectedError,
		);
	});

	it("is rejected when STACK cannot read the teacher answer in the question variables", async () => {
		api.answerWith(() => invalidTeacherAnswerReply());

		await expect(
			checker.check({ references: ["2x"], response: "x+x", settings: algEquiv }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerRejectedError);
	});

	it("is rejected, without calling STACK, when the student's LaTeX is outside what the converter reads", async () => {
		await expect(
			checker.check({ references: ["2x"], response: "\\int x\\,\\mathrm{d}x", settings: algEquiv }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerRejectedError);
		expect(api.requests).toHaveLength(0);
	});

	it("is rejected, without calling STACK, when the teacher's LaTeX is outside what the converter reads", async () => {
		await expect(
			checker.check({ references: ["x=1"], response: "x+x", settings: algEquiv }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerRejectedError);
		expect(api.requests).toHaveLength(0);
	});

	it("is rejected, without calling STACK, when equivalent is given LaTeX outside what the converter reads", async () => {
		await expect(checker.equivalent("x+x", "\\text{two x}", algEquiv, freshSignal())).rejects.toBeInstanceOf(
			CheckerRejectedError,
		);
		expect(api.requests).toHaveLength(0);
	});

	it("is rejected, without calling STACK, when the settings name an answer test it does not know", async () => {
		const unknown: StackCheckSettings = { answerTest: "NotATest</answertest><answertest>AlgEquiv" };

		await expect(
			checker.check({ references: ["2x"], response: "x+x", settings: unknown }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerRejectedError);
		expect(api.requests).toHaveLength(0);
	});

	it("is unavailable when STACK cannot reach Maxima (500)", async () => {
		api.answerWith(() => processingErrorReply());

		await expect(
			checker.check({ references: ["2x"], response: "x+x", settings: algEquiv }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it.each([
		["a malformed request (400)", 400],
		["a missing route (404)", 404],
		["a bad gateway (502)", 502],
		["an outage (503)", 503],
	])("is unavailable when STACK answers %s", async (_label, status) => {
		api.answerWith(() => stackError(status, "Something went wrong"));

		await expect(
			checker.check({ references: ["2x"], response: "x+x", settings: algEquiv }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("is unavailable when an error status comes with a body that is not JSON", async () => {
		api.answerWith(() => ({ httpStatus: 502, rawBody: "<html>Bad Gateway</html>", contentType: "text/html" }));

		await expect(
			checker.check({ references: ["2x"], response: "x+x", settings: algEquiv }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("is unavailable when STACK answers 200 with a body that is not JSON", async () => {
		api.answerWith(() => ({ rawBody: "<br /><b>Fatal error</b>", contentType: "text/html" }));

		await expect(
			checker.check({ references: ["2x"], response: "x+x", settings: algEquiv }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("is unavailable when a gradable answer comes without the tree's result", async () => {
		api.answerWith(() => ({ rawBody: JSON.stringify({ isgradable: true, score: 1, prtresults: [] }) }));

		await expect(
			checker.check({ references: ["2x"], response: "x+x", settings: algEquiv }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("is unavailable when the tree's result has no numeric score", async () => {
		api.answerWith(() => ({
			rawBody: JSON.stringify({ isgradable: true, score: null, prtresults: { prt1: { score: null } } }),
		}));

		await expect(checker.equivalent("x+x", "2x", algEquiv, freshSignal())).rejects.toBeInstanceOf(
			CheckerUnavailableError,
		);
	});

	it("is unavailable when the answer says nothing about whether it was gradable", async () => {
		api.answerWith(() => ({ rawBody: JSON.stringify({ message: "ok" }) }));

		await expect(
			checker.check({ references: ["2x"], response: "x+x", settings: algEquiv }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("is unavailable when the connection is refused", async () => {
		const unreachable = createStackChecker({ url: await refusedUrl() });

		await expect(
			unreachable.check({ references: ["2x"], response: "x+x", settings: algEquiv }, freshSignal()),
		).rejects.toBeInstanceOf(CheckerUnavailableError);
	});
});

describe("error messages", () => {
	// Convertible LaTeX, so it reaches STACK; distinctive in LaTeX and in Maxima.
	const SECRET_RESPONSE = "\\frac{qqq}{www}";
	const SECRET_REFERENCE = "\\sqrt{kkk}";
	const SECRET_FRAGMENTS = ["qqq", "www", "q*q*q", "w*w*w", "kkk", "k*k*k"];

	/** Echoes the answer and the question variables into its message, as STACK does for a bad teacher answer. */
	function echoingBackend(status: number) {
		return (request: RecordedStackRequest) =>
			stackError(
				status,
				`Error(s) in question-variables: ${readStackDefinition(request.body?.questionDefinition ?? "").questionVariables} ans1: ${
					request.body?.answers?.ans1 ?? ""
				}`,
			);
	}

	function expectNoAnswerIn(error: unknown): void {
		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		for (const fragment of SECRET_FRAGMENTS) {
			expect(message).not.toContain(fragment);
		}
		expect(message).not.toContain("question-variables");
	}

	it.each([500, 503])("never contain the answers when STACK echoes them (%i)", async (status) => {
		api.answerWith(echoingBackend(status));

		const error = await rejectionOf(
			checker.check({ references: [SECRET_REFERENCE], response: SECRET_RESPONSE, settings: algEquiv }, freshSignal()),
		);

		expectNoAnswerIn(error);
	});

	it("never contain the answers given to equivalent", async () => {
		api.answerWith(echoingBackend(500));

		const error = await rejectionOf(checker.equivalent(SECRET_RESPONSE, SECRET_REFERENCE, algEquiv, freshSignal()));

		expectNoAnswerIn(error);
	});

	it("never contain the answers when STACK cannot grade them", async () => {
		api.answerWith(() => ungradableReply());

		const error = await rejectionOf(
			checker.check({ references: [SECRET_REFERENCE], response: SECRET_RESPONSE, settings: algEquiv }, freshSignal()),
		);

		expect(error).toBeInstanceOf(CheckerRejectedError);
		expectNoAnswerIn(error);
	});

	it("never contain LaTeX the converter could not read", async () => {
		const error = await rejectionOf(
			checker.check({ references: ["2x"], response: "\\text{qqq}", settings: algEquiv }, freshSignal()),
		);

		expect(error).toBeInstanceOf(CheckerRejectedError);
		expectNoAnswerIn(error);
	});
});

/**
 * A preview (ADR-014) posts the same one-input question to `/validate` with
 * the student's answer as Maxima and `inputName` ans1. Recorded: `2*x*y`
 * answers 200 `{ "validation": "<p>Your last answer was interpreted as
 * follows: \\[ 2\\cdot x\\cdot y \\]</p><input ... />The variables found in
 * your answer were: ...", "iframes": [] }`, and an answer STACK cannot read
 * (`x^`) answers a validation with an element of the class `stackinputerror`.
 * `1/0` is read, so its validation has both the reading and the error.
 */
describe("preview", () => {
	function previewThrough(
		adapter: Checker<StackCheckSettings>,
		latex: string,
		answerTest: StackAnswerTest = "AlgEquiv",
		signal: AbortSignal = freshSignal(),
	) {
		if (adapter.preview === undefined) {
			throw new Error("the STACK adapter has no preview");
		}
		return adapter.preview(latex, settingsFor(answerTest), signal);
	}

	function previewOf(latex: string, answerTest: StackAnswerTest = "AlgEquiv", signal: AbortSignal = freshSignal()) {
		return previewThrough(checker, latex, answerTest, signal);
	}

	beforeEach(() => {
		api.answerWith(() => readableValidationReply());
	});

	it("posts JSON to /validate on the STACK API, and nowhere else", async () => {
		await previewOf("2xy");

		expect(api.requests).toHaveLength(1);
		expect(api.requests[0]?.method).toBe("POST");
		expect(api.requests[0]?.path).toBe("/validate");
		expect(api.requests[0]?.contentType).toMatch(/^application\/json/);
	});

	it("finds /validate under a base URL given with a trailing slash", async () => {
		const slashed = createStackChecker({ url: `${api.url}/` });

		await previewThrough(slashed, "2xy");

		expect(api.requests[0]?.path).toBe("/validate");
	});

	it("sends the answer as Maxima, as the only answer, with the input to validate, no seed and English", async () => {
		await previewOf("2xy");

		const body = api.requests[0]?.body;
		expect(body?.answers).toEqual({ ans1: "2*x*y" });
		expect(body?.inputName).toBe("ans1");
		expect(body?.seed).toBeNull();
		expect(body?.lang).toBe("en");
	});

	it("sends the one-input question the checks use", async () => {
		await previewOf("2xy");

		const xml = api.requests[0]?.body?.questionDefinition ?? "";
		expect(xml).toContain("[[input:ans1]]");
		expect(xml).toContain("<name>ans1</name>");
		const definition = definitionSent();
		expect(definition.questionCount).toBe(1);
		expect(definition.questionType).toBe("io.github.m-messer.engageed.stack");
		expect(definition.inputs).toHaveLength(1);
		expect(definition.inputs[0]?.name).toBe("ans1");
	});

	it.each(STACK_ANSWER_TESTS)("sends a question that STACK can load under %s", async (answerTest) => {
		await previewOf("2xy", answerTest);

		expect(definitionSent().inputs).toHaveLength(1);
	});

	it("answers STACK's own reading, the LaTeX between the display maths delimiters", async () => {
		await expect(previewOf("2xy")).resolves.toEqual({ reading: "2\\cdot x\\cdot y" });
	});

	it("answers a reading that has fractions and functions as STACK wrote it", async () => {
		api.answerWith(() => readableValidationReply("\\frac{x^2}{2}+\\sin \\left( x \\right)"));

		await expect(previewOf("\\frac{x^2}{2}+\\sin(x)")).resolves.toEqual({
			reading: "\\frac{x^2}{2}+\\sin \\left( x \\right)",
		});
	});

	it("is rejected when the validation holds an element of the class stackinputerror", async () => {
		api.answerWith(() => unreadableValidationReply());

		await expect(previewOf("x+1")).rejects.toBeInstanceOf(CheckerRejectedError);
	});

	it("leaves a stackinputerror rejection unmarked as an unsupported form", async () => {
		api.answerWith(() => unreadableValidationReply());

		const error = await previewOf("x+1").catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(CheckerRejectedError);
		expect((error as CheckerRejectedError).unsupportedForm).toBe(false);
	});

	it("marks the converter's refusal as an unsupported form", async () => {
		const error = await previewOf("\\int x\\,\\mathrm{d}x").catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(CheckerRejectedError);
		expect((error as CheckerRejectedError).unsupportedForm).toBe(true);
	});

	it("is rejected when STACK read the answer but found it invalid, though the reading is there too", async () => {
		api.answerWith(() => invalidButReadValidationReply());

		await expect(previewOf("\\frac{1}{0}")).rejects.toBeInstanceOf(CheckerRejectedError);
	});

	it.each([
		["LaTeX the converter does not read", "\\int x\\,\\mathrm{d}x"],
		["an answer that does not parse", "x^"],
		["an answer with a text command", "\\text{hello}"],
	])("is rejected, without calling STACK, for %s", async (_label, latex) => {
		await expect(previewOf(latex)).rejects.toBeInstanceOf(CheckerRejectedError);
		expect(api.requests).toHaveLength(0);
	});

	it("is unavailable when the validation lacks the interpreted-as paragraph", async () => {
		api.answerWith(() => validationReply("<p>Something else entirely</p>"));

		await expect(previewOf("2xy")).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("is unavailable when the validation is empty", async () => {
		api.answerWith(() => validationReply(""));

		await expect(previewOf("2xy")).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("is unavailable when the answer has no validation string", async () => {
		api.answerWith(() => ({ rawBody: JSON.stringify({ iframes: [] }) }));

		await expect(previewOf("2xy")).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it.each([
		["a tag", "x<y"],
		["a tag opening", "<b>x</b>"],
		["an ampersand", "x&y"],
		["an entity", "x&lt;y"],
	])("is unavailable when the reading holds %s, so HTML would reach the page", async (_label, readBack) => {
		api.answerWith(() => readableValidationReply(readBack));

		await expect(previewOf("2xy")).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("answers a reading of exactly PREVIEW_LATEX_MAX_LENGTH characters", async () => {
		const readBack = "x".repeat(PREVIEW_LATEX_MAX_LENGTH);
		api.answerWith(() => readableValidationReply(readBack));

		await expect(previewOf("2xy")).resolves.toEqual({ reading: readBack });
	});

	it("is unavailable when the reading is longer than PREVIEW_LATEX_MAX_LENGTH", async () => {
		api.answerWith(() => readableValidationReply("x".repeat(PREVIEW_LATEX_MAX_LENGTH + 1)));

		await expect(previewOf("2xy")).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it.each([
		["a server error (500)", 500],
		["a service error (503)", 503],
		["a missing page (404)", 404],
	])("is unavailable when STACK answers %s", async (_label, status) => {
		api.answerWith(() => stackError(status, "An Error occured while processing the question"));

		await expect(previewOf("2xy")).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("is unavailable when a 200 comes with a body that is not JSON", async () => {
		api.answerWith(() => ({ rawBody: "<html>oops</html>" }));

		await expect(previewOf("2xy")).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("is unavailable when the connection is refused", async () => {
		const unreachable = createStackChecker({ url: await refusedUrl() });

		await expect(previewThrough(unreachable, "2xy")).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it("passes the abort signal to its fetch", async () => {
		const signals: (AbortSignal | null | undefined)[] = [];
		const recordingFetch: typeof fetch = (input, init) => {
			signals.push(init?.signal);
			return fetch(input, init);
		};
		const recordingChecker = createStackChecker({ url: api.url, fetch: recordingFetch });
		const controller = new AbortController();

		await previewThrough(recordingChecker, "2xy", "AlgEquiv", controller.signal);

		expect(signals).toEqual([controller.signal]);
	});

	it("stops a call STACK has not answered when the signal fires", async () => {
		api.answerWith(() => "hang");
		const controller = new AbortController();

		const pending = previewOf("2xy", "AlgEquiv", controller.signal);
		setTimeout(() => controller.abort(), 20);

		await expect(pending).rejects.toBeDefined();
	});

	it("rejects at once when the signal has already fired", async () => {
		await expect(previewOf("2xy", "AlgEquiv", AbortSignal.abort())).rejects.toBeDefined();
	});

	describe("error messages", () => {
		// Convertible LaTeX, so it reaches STACK; distinctive in LaTeX and in Maxima.
		const SECRET = "\\frac{qqq}{www}";
		const SECRET_FRAGMENTS = ["qqq", "www", "q*q*q", "w*w*w"];

		function expectNothingSecretIn(error: unknown): void {
			expect(error).toBeInstanceOf(Error);
			const message = (error as Error).message;
			for (const fragment of SECRET_FRAGMENTS) {
				expect(message).not.toContain(fragment);
			}
			expect(message).not.toContain("stackinputerror");
			expect(message).not.toContain("invalid final character");
			expect(message).not.toContain("interpreted as follows");
		}

		it("never contain the answer or STACK's text when STACK echoes them in a rejection", async () => {
			api.answerWith((request) =>
				validationReply(
					`<p>Your last answer was interpreted as follows: <span class="stacksyntaxexample">${request.body?.answers?.ans1 ?? ""}</span></p><div class="alert alert-danger stackinputerror">This answer is invalid. ${
						request.body?.answers?.ans1 ?? ""
					} is an invalid final character</div>`,
				),
			);

			const error = await rejectionOf(previewOf(SECRET));

			expect(error).toBeInstanceOf(CheckerRejectedError);
			expectNothingSecretIn(error);
		});

		it("never contain the answer or STACK's text when STACK echoes them in an error", async () => {
			api.answerWith((request) =>
				stackError(500, `Error: ${request.body?.answers?.ans1 ?? ""} interpreted as follows`),
			);

			const error = await rejectionOf(previewOf(SECRET));

			expect(error).toBeInstanceOf(CheckerUnavailableError);
			expectNothingSecretIn(error);
		});

		it("never contain the reading when it is refused for its markup", async () => {
			api.answerWith(() => readableValidationReply("qqq<script>www</script>"));

			const error = await rejectionOf(previewOf(SECRET));

			expect(error).toBeInstanceOf(CheckerUnavailableError);
			expectNothingSecretIn(error);
			expect((error as Error).message).not.toContain("script");
		});

		it("never contain LaTeX the converter could not read", async () => {
			const error = await rejectionOf(previewOf("\\text{qqq}"));

			expect(error).toBeInstanceOf(CheckerRejectedError);
			expectNothingSecretIn(error);
		});
	});
});
