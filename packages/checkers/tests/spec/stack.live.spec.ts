import { describe, expect, it } from "vitest";
import type { StackAnswerTest } from "@engageed/shared";
import { CheckerRejectedError } from "../../src/errors.js";
import { createStackChecker } from "../../src/stack.js";
import { latexToMaxima } from "../../src/stack-latex.js";
import type { StackCheckSettings } from "../../src/types.js";

/**
 * The live contract test for the STACK adapter, against the real STACK API
 * on goemaxima (stackmaths/stackapi and mathinstitut/goemaxima, the same
 * STACK release). It runs when the API answers at TEST_CHECKER_STACK_URL
 * (default http://127.0.0.1:8091), is skipped when it does not, and fails
 * instead under REQUIRE_TEST_SERVICES=1 (set by `npm run test:integration`).
 *
 * The probe, and the wire protocol section, send a question definition of
 * their own: the minimal one-input, one-tree question recorded when the
 * images were chosen.
 */

const servicesRequired = process.env.REQUIRE_TEST_SERVICES === "1";
const baseUrl = (process.env.TEST_CHECKER_STACK_URL ?? "http://127.0.0.1:8091").replace(/\/+$/, "");
const LIVE_TIMEOUT_MS = 30_000;

/** A one-input, one-node AlgEquiv question with the teacher answer `ta1` set to the Maxima given. */
function algEquivQuestion(teacherMaxima: string): string {
	return [
		'<quiz><question type="stack"><name><text>EngageEd live test</text></name>',
		'<questiontext format="html"><text>[[input:ans1]] [[validation:ans1]]</text></questiontext>',
		`<questionvariables><text>ta1: ${teacherMaxima};</text></questionvariables>`,
		'<specificfeedback format="html"><text>[[feedback:prt1]]</text></specificfeedback>',
		"<questionsimplify>0</questionsimplify>",
		"<input><name>ans1</name><type>algebraic</type><tans>ta1</tans><forbidfloat>0</forbidfloat>",
		"<requirelowestterms>0</requirelowestterms><checkanswertype>0</checkanswertype><insertstars>0</insertstars></input>",
		"<prt><name>prt1</name><autosimplify>0</autosimplify><feedbackstyle>1</feedbackstyle>",
		"<node><name>0</name><answertest>AlgEquiv</answertest><sans>ans1</sans><tans>ta1</tans><testoptions></testoptions><quiet>1</quiet>",
		"<truescoremode>=</truescoremode><truescore>1</truescore><truenextnode>-1</truenextnode><trueanswernote>prt1-0-T</trueanswernote>",
		"<falsescoremode>=</falsescoremode><falsescore>0</falsescore><falsenextnode>-1</falsenextnode><falseanswernote>prt1-0-F</falseanswernote></node>",
		"</prt></question></quiz>",
	].join("");
}

async function grade(teacherMaxima: string, answerMaxima: string, signal: AbortSignal): Promise<Response> {
	return fetch(`${baseUrl}/grade`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			questionDefinition: algEquivQuestion(teacherMaxima),
			seed: null,
			lang: "en",
			answers: { ans1: answerMaxima },
		}),
		signal,
	});
}

async function stackAnswers(): Promise<boolean> {
	try {
		const response = await grade("1", "1", AbortSignal.timeout(10_000));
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

function freshSignal(): AbortSignal {
	return AbortSignal.timeout(LIVE_TIMEOUT_MS);
}

function settingsFor(answerTest: StackAnswerTest): StackCheckSettings {
	return { answerTest };
}

describe.runIf(servicesRequired && !reachable)("the STACK API (required)", () => {
	it("can reach the STACK API", () => {
		expect.fail(`REQUIRE_TEST_SERVICES=1 but no STACK API graded an answer at ${baseUrl}`);
	});
});

describe.skipIf(!reachable)("against the live STACK API", () => {
	describe("the wire protocol the adapter relies on", () => {
		it(
			"grades an equivalent answer with isgradable true and the tree scoring 1",
			async () => {
				const response = await grade("2*x", "x+x", freshSignal());

				expect(response.status).toBe(200);
				const body = (await response.json()) as Record<string, unknown>;
				expect(body).toMatchObject({
					isgradable: true,
					score: 1,
					prtresults: { prt1: { score: 1, errors: [] } },
				});
			},
			LIVE_TIMEOUT_MS,
		);

		it(
			"grades a different answer with the tree scoring 0",
			async () => {
				const body = (await (await grade("2*x", "3*x", freshSignal())).json()) as Record<string, unknown>;

				expect(body).toMatchObject({ isgradable: true, score: 0, prtresults: { prt1: { score: 0 } } });
			},
			LIVE_TIMEOUT_MS,
		);

		it(
			"answers an answer it cannot read with isgradable false",
			async () => {
				const response = await grade("2*x", "2*(x+", freshSignal());

				expect(response.status).toBe(200);
				expect(await response.json()).toMatchObject({ isgradable: false, score: null, prtresults: [] });
			},
			LIVE_TIMEOUT_MS,
		);

		it(
			"answers a teacher answer that does not parse with a 500 about the question variables",
			async () => {
				const response = await grade("2*(x+", "x", freshSignal());

				expect(response.status).toBe(500);
				const body = (await response.json()) as { message?: string };
				expect(body.message).toMatch(/^Error\(s\) in question-variables/);
			},
			LIVE_TIMEOUT_MS,
		);

		it.each([
			["2x", "x+x"],
			["(x+1)(x-1)", "x^2-1"],
			["\\frac{1}{2}x", "x/2"],
			["\\frac12x", "x/2"],
			["0.5x", "x/2"],
			["-x^{2}", "-(x*x)"],
			["2-(-x)", "2+x"],
			["x^{-1}", "1/x"],
			["(x+1)^2", "x^2+2*x+1"],
			["\\sqrt[3]{x}", "x^(1/3)"],
			["\\sqrt{\\left(x\\right)}", "x^(1/2)"],
			["x^{\\frac{1}{2}}", "sqrt(x)"],
			["\\sin\\left(x\\right)+1", "1+sin(x)"],
			["\\cos(2x)", "cos(x)^2-sin(x)^2"],
			["\\tan x", "sin(x)/cos(x)"],
			["\\ln x", "log(x)"],
			["\\exp\\left(x\\right)", "%e^x"],
			["\\exponentialE^{x}", "exp(x)"],
			["e^{x}", "exp(x)"],
			["2\\pi r", "2*r*%pi"],
			["\\imaginaryI^2", "-1"],
			["xy", "y*x"],
			["6\\div 2", "3"],
		])(
			"reads the converter's Maxima for %s as the same as %s",
			async (latex, reference) => {
				const body = (await (await grade(reference, latexToMaxima(latex), freshSignal())).json()) as Record<
					string,
					unknown
				>;

				expect(body).toMatchObject({ isgradable: true, score: 1 });
			},
			LIVE_TIMEOUT_MS,
		);
	});

	describe("the adapter", () => {
		const checker = createStackChecker({ url: baseUrl });

		const cases: [answerTest: StackAnswerTest, teacher: string, response: string, correct: boolean][] = [
			["AlgEquiv", "2x", "x+x", true],
			["AlgEquiv", "2x", "3x", false],
			["AlgEquiv", "\\frac{x}{2}", "0.5x", true],
			["AlgEquiv", "\\frac{x}{2}", "\\frac12x", true],
			["AlgEquiv", "\\exp\\left(x\\right)", "\\exponentialE^{x}", true],
			// A power or division after a fraction or an nth root applies to the whole of it.
			["AlgEquiv", "\\frac{x^{2}}{y^{2}}", "\\frac{x}{y}^{2}", true],
			["AlgEquiv", "\\frac{x}{y^{2}}", "\\frac{x}{y}^{2}", false],
			["AlgEquiv", "x^{\\frac{2}{3}}", "\\sqrt[3]{x}^{2}", true],
			["AlgEquiv", "\\frac{bx}{a}", "x\\div\\frac{a}{b}", true],
			["EqualComAss", "x+1", "1+x", true],
			["EqualComAss", "2x", "x+x", false],
			["EqualComAss", "x+x", "x+x", true],
			["FacForm", "x^{2}-1", "(x-1)(x+1)", true],
			["FacForm", "x^{2}-1", "\\left(x+1\\right)\\left(x-1\\right)", true],
			["FacForm", "x^{2}-1", "x^2-1", false],
			["FacForm", "x^{2}-1", "(x+1)(x-2)", false],
			["FacForm", "a^{2}-b^{2}", "(a-b)(a+b)", true],
			["FacForm", "a^{2}-b^{2}", "a^2-b^2", false],
			["Expanded", "x^{2}+2x+1", "1+2x+x^2", true],
			["Expanded", "x^{2}+2x+1", "(x+1)^2", false],
			["Expanded", "x^{2}+2x+1", "x^2+2x+2", false],
		];

		it.each(cases)(
			"under %s, against %s, marks %s correct: %s",
			async (answerTest, teacher, response, correct) => {
				const result = await checker.check(
					{ references: [teacher], response, settings: settingsFor(answerTest) },
					freshSignal(),
				);

				expect(result).toEqual({ correct });
			},
			LIVE_TIMEOUT_MS,
		);

		it(
			"says two equivalent answers are equivalent and two different ones are not",
			async () => {
				expect(await checker.equivalent("x+x", "2x", settingsFor("AlgEquiv"), freshSignal())).toBe(true);
				expect(await checker.equivalent("\\frac12x", "\\frac{x}{2}", settingsFor("AlgEquiv"), freshSignal())).toBe(true);
				expect(await checker.equivalent("3x", "2x", settingsFor("AlgEquiv"), freshSignal())).toBe(false);
			},
			LIVE_TIMEOUT_MS,
		);

		it(
			"compares by algebraic equivalence even when the question's answer test judges the form",
			async () => {
				expect(await checker.equivalent("x+x", "2x", settingsFor("EqualComAss"), freshSignal())).toBe(true);
				expect(await checker.equivalent("(x+1)^2", "x^{2}+2x+1", settingsFor("Expanded"), freshSignal())).toBe(true);
				expect(await checker.equivalent("x^2-1", "(x-1)(x+1)", settingsFor("FacForm"), freshSignal())).toBe(true);
			},
			LIVE_TIMEOUT_MS,
		);

		it(
			"rejects a response STACK cannot grade",
			async () => {
				await expect(
					checker.check(
						{ references: ["2x"], response: "\\frac{1}{0}", settings: settingsFor("AlgEquiv") },
						freshSignal(),
					),
				).rejects.toBeInstanceOf(CheckerRejectedError);
			},
			LIVE_TIMEOUT_MS,
		);

		it(
			"rejects a teacher answer STACK cannot grade",
			async () => {
				await expect(
					checker.check(
						{ references: ["\\frac{1}{0}"], response: "x", settings: settingsFor("AlgEquiv") },
						freshSignal(),
					),
				).rejects.toBeInstanceOf(CheckerRejectedError);
			},
			LIVE_TIMEOUT_MS,
		);

		it(
			"rejects LaTeX the converter does not read",
			async () => {
				await expect(
					checker.check(
						{ references: ["2x"], response: "\\int x\\,\\mathrm{d}x", settings: settingsFor("AlgEquiv") },
						freshSignal(),
					),
				).rejects.toBeInstanceOf(CheckerRejectedError);
				await expect(
					checker.equivalent("2(x+", "2x", settingsFor("AlgEquiv"), freshSignal()),
				).rejects.toBeInstanceOf(CheckerRejectedError);
			},
			LIVE_TIMEOUT_MS,
		);
	});

	describe("previews (ADR-014)", () => {
		const checker = createStackChecker({ url: baseUrl });

		function previewOf(latex: string) {
			if (checker.preview === undefined) {
				throw new Error("the STACK adapter has no preview");
			}
			return checker.preview(latex, settingsFor("AlgEquiv"), freshSignal());
		}

		it(
			"reads 2xy back as STACK reads it, with the product written out",
			async () => {
				const result = await previewOf("2xy");

				expect(result.reading).toContain("\\cdot");
				expect(result.reading).not.toMatch(/[<&]/);
			},
			LIVE_TIMEOUT_MS,
		);

		it(
			"reads a fraction back as LaTeX without HTML",
			async () => {
				const result = await previewOf("\\frac{x^{2}}{2}+\\sin(x)");

				expect(result.reading).toContain("\\frac");
				expect(result.reading).not.toMatch(/[<&]/);
			},
			LIVE_TIMEOUT_MS,
		);

		it(
			"rejects an answer the converter reads but STACK finds invalid, such as a division by zero",
			async () => {
				await expect(previewOf("\\frac{1}{0}")).rejects.toBeInstanceOf(CheckerRejectedError);
			},
			LIVE_TIMEOUT_MS,
		);

		it(
			"rejects, without calling STACK, an answer the converter does not read",
			async () => {
				await expect(previewOf("x^")).rejects.toBeInstanceOf(CheckerRejectedError);
			},
			LIVE_TIMEOUT_MS,
		);
	});
});
