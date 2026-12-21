import { CheckerRejectedError } from "@engageed/plugin-sdk/server";
import { describe, expect, it } from "vitest";
import { latexToMaxima } from "../../src/stack-latex.js";

/**
 * The STACK adapter converts LaTeX, as MathLive sends it, into the Maxima
 * the STACK API reads (ADR-012). The converter supports a closed set of
 * constructs, listed here with the exact Maxima each gives; anything else is
 * `CheckerRejectedError`, so an answer it cannot translate is "could not
 * check", never incorrect.
 *
 * The Maxima keeps the form the student wrote: it never simplifies,
 * reorders or expands, because STACK's EqualComAss, FacForm and Expanded
 * answer tests judge the form. Fractions parenthesise both parts and powers
 * their exponent, so precedence never depends on what was inside. Implicit
 * multiplication becomes `*`, and a run of letters is a product of
 * single-letter variables (`xy` is `x*y`). `e` and `\exponentialE` are
 * Euler's number `%e`, `i` and `\imaginaryI` are `%i`, `\pi` is `%pi`, and
 * `\ln` and `\log` are both Maxima's natural `log`; a logarithm with a base
 * is rejected rather than read as natural. `\pm` is rejected: it stands for
 * two answers, not one expression.
 *
 * The MathLive spellings below were recorded from MathLive 0.111.4 by
 * typing into a `<math-field>`: for example `2(x+1)` gives
 * `2\left(x+1\right)`, `sqrt(x)` gives `\sqrt{\left(x\right)}`, `1/2` then
 * `x` gives `\frac12x`, `x*y` gives `x\cdot y`, `e^x` gives `e^{x}`, its
 * keyboard's keys give `\exponentialE` and `\imaginaryI`, and an empty slot
 * is `\placeholder{}`.
 *
 * Every Maxima string in the table was graded against a hand-written
 * equivalent by the real STACK API (AlgEquiv), so each parses there with the
 * meaning intended.
 */

const SUPPORTED: { group: string; cases: [latex: string, maxima: string][] }[] = [
	{
		group: "numbers",
		cases: [
			["7", "7"],
			["42", "42"],
			["3.14", "3.14"],
			["0.5x", "0.5*x"],
		],
	},
	{
		group: "variables",
		cases: [
			["x", "x"],
			["xy", "x*y"],
			["2xy", "2*x*y"],
			["\\mathrm{x}", "x"],
		],
	},
	{
		group: "implicit multiplication",
		cases: [
			["2x", "2*x"],
			["2 x", "2*x"],
			["2(x+1)", "2*(x+1)"],
			["(x+1)(x-1)", "(x+1)*(x-1)"],
			["x(x+1)", "x*(x+1)"],
			["2\\sin(x)", "2*sin(x)"],
			["2\\pi", "2*%pi"],
			["2\\sqrt{x}", "2*sqrt(x)"],
			["2\\pi r", "2*%pi*r"],
		],
	},
	{
		group: "operators",
		cases: [
			["x+1", "x+1"],
			["x-1", "x-1"],
			["2\\cdot x", "2*x"],
			["2\\times x", "2*x"],
			["2\\times 3", "2*3"],
			["6\\div 2", "6/2"],
		],
	},
	{
		group: "the form as written, never simplified, reordered or expanded",
		cases: [
			["x+x", "x+x"],
			["1+x", "1+x"],
			["x\\cdot x", "x*x"],
			["(x-1)(x+1)", "(x-1)*(x+1)"],
			["x^{2}+2x+1", "x^(2)+2*x+1"],
		],
	},
	{
		group: "unary minus",
		cases: [
			["-x", "-x"],
			["-2x", "-2*x"],
			["-x^{2}", "-x^(2)"],
			["2-(-x)", "2-(-x)"],
			["-(x+1)", "-(x+1)"],
		],
	},
	{
		group: "fractions",
		cases: [
			["\\frac{1}{2}", "((1)/(2))"],
			["\\frac{x+1}{2}", "((x+1)/(2))"],
			["\\frac{1}{2}x", "((1)/(2))*x"],
			["\\frac12", "((1)/(2))"],
			["\\frac12x", "((1)/(2))*x"],
			["\\dfrac{1}{2}", "((1)/(2))"],
			["\\frac{\\sqrt{x}}{2}", "((sqrt(x))/(2))"],
			["\\frac{x}{y}^{2}", "((x)/(y))^(2)"],
			["x\\div\\frac{a}{b}", "x/((a)/(b))"],
		],
	},
	{
		group: "powers",
		cases: [
			["x^2", "x^(2)"],
			["x^{2}", "x^(2)"],
			["x^{10}", "x^(10)"],
			["x^{-1}", "x^(-1)"],
			["x^{n+1}", "x^(n+1)"],
			["(x+1)^2", "(x+1)^(2)"],
			["2^{x}", "2^(x)"],
			["x^2y", "x^(2)*y"],
			["x^{\\frac{1}{2}}", "x^(((1)/(2)))"],
		],
	},
	{
		group: "roots",
		cases: [
			["\\sqrt{x}", "sqrt(x)"],
			["\\sqrt{x+1}", "sqrt(x+1)"],
			["\\sqrt[3]{x}", "((x)^(1/(3)))"],
			["\\sqrt[3]{x}^{2}", "((x)^(1/(3)))^(2)"],
		],
	},
	{
		group: "fences",
		cases: [
			["\\left(x+1\\right)", "(x+1)"],
			["\\left(x\\right)", "(x)"],
			["2\\left(x+1\\right)", "2*(x+1)"],
			["\\left(x+1\\right)\\left(x-1\\right)", "(x+1)*(x-1)"],
			["x\\left(x+1\\right)", "x*(x+1)"],
			["\\left(x+1\\right)^2", "(x+1)^(2)"],
			["\\sqrt{\\left(x\\right)}", "sqrt((x))"],
		],
	},
	{
		group: "functions",
		cases: [
			["\\sin(x)", "sin(x)"],
			["\\sin x", "sin(x)"],
			["\\sin{x}", "sin(x)"],
			["\\sin\\left(x\\right)", "sin(x)"],
			["\\sin x+1", "sin(x)+1"],
			["\\cos(2x)", "cos(2*x)"],
			["\\cos\\left(2x\\right)", "cos(2*x)"],
			["\\tan(x)", "tan(x)"],
			["\\tan x", "tan(x)"],
			["\\ln(x)", "log(x)"],
			["\\ln x", "log(x)"],
			["\\ln\\left(x\\right)", "log(x)"],
			["\\log(x)", "log(x)"],
			["\\exp(x)", "exp(x)"],
			["\\exp\\left(x\\right)", "exp(x)"],
			["\\sin(x)+\\cos(x)", "sin(x)+cos(x)"],
		],
	},
	{
		group: "constants",
		cases: [
			["\\pi", "%pi"],
			["e", "%e"],
			["e^{x}", "%e^(x)"],
			["\\exponentialE", "%e"],
			["\\exponentialE^{x}", "%e^(x)"],
			["\\mathrm{e}^{x}", "%e^(x)"],
			["\\mathrm{e}^x", "%e^(x)"],
			["i", "%i"],
			["\\imaginaryI", "%i"],
			["2\\imaginaryI", "2*%i"],
		],
	},
	{
		group: "MathLive's spacing",
		cases: [
			["2\\,x", "2*x"],
			["x\\,y", "x*y"],
			["\\, x+1 \\,", "x+1"],
		],
	},
];

/** LaTeX outside the supported set, each rejected. */
const UNSUPPORTED: [label: string, latex: string][] = [
	["nothing", ""],
	["only spaces", "   "],
	["an integral", "\\int_{0}^{1} x\\,\\mathrm{d}x"],
	["a sum", "\\sum_{n=1}^{10} n"],
	["a product operator", "\\prod_{n=1}^{3} n"],
	["a matrix", "\\begin{pmatrix}1 & 2\\\\ 3 & 4\\end{pmatrix}"],
	["text", "\\text{secret}"],
	["a link", "\\href{https://evil.example}{x}"],
	["an equation", "x=1"],
	["an inequality (\\le)", "x\\le 1"],
	["an inequality (<)", "x<1"],
	["an inequality (\\ge)", "x\\ge 1"],
	["plus or minus", "\\pm 1"],
	["plus or minus between terms", "x\\pm 1"],
	["an empty slot", "\\placeholder{}"],
	["a fraction with an empty slot", "\\frac{\\placeholder{}}{2}"],
	["a fraction with an empty part", "\\frac{1}{}"],
	["an empty exponent", "x^{}"],
	["an empty root", "\\sqrt{}"],
	["a logarithm with a base", "\\log_{10}(x)"],
	["MathLive's logarithm with a base slot", "\\log_{\\left(x\\right)}"],
	["an unknown command", "\\foo{x}"],
	["a named operator", "\\operatorname{secret}(x)"],
	["an unclosed parenthesis", "(x+1"],
	["an unclosed fence", "\\left(x+1"],
	["a stray closing parenthesis", "x+1)"],
	["a dangling operator", "2+"],
	["a statement separator", "x;y"],
	["a Maxima assignment", "x:1"],
];

describe("latexToMaxima, the supported constructs", () => {
	for (const { group, cases } of SUPPORTED) {
		describe(group, () => {
			it.each(cases)("converts %s to %s", (latex, maxima) => {
				expect(latexToMaxima(latex)).toBe(maxima);
			});
		});
	}
});

describe("latexToMaxima, unsupported input", () => {
	it.each(UNSUPPORTED)("rejects %s", (_label, latex) => {
		expect(() => latexToMaxima(latex)).toThrow(CheckerRejectedError);
	});

	it.each(UNSUPPORTED.filter(([, latex]) => latex.trim() !== ""))(
		"rejects %s with a message that contains none of the input",
		(_label, latex) => {
			let thrown: unknown;
			try {
				latexToMaxima(latex);
			} catch (error) {
				thrown = error;
			}

			expect(thrown).toBeInstanceOf(CheckerRejectedError);
			const message = (thrown as Error).message;
			expect(message).not.toContain(latex);
			expect(message).not.toContain("secret");
			expect(message).not.toContain("evil");
		},
	);
});

describe("latexToMaxima, refusals", () => {
	it.each(UNSUPPORTED)("marks the refusal of %s as an unsupported form", (_label, latex) => {
		let thrown: unknown;
		try {
			latexToMaxima(latex);
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(CheckerRejectedError);
		expect((thrown as CheckerRejectedError).unsupportedForm).toBe(true);
	});
});

describe("latexToMaxima, round trips", () => {
	const allCases = SUPPORTED.flatMap(({ cases }) => cases);

	it.each([
		["2x", "2 x", "2\\,x", "2\\cdot x", "2\\times x"],
		["x^2", "x^{2}"],
		["(x+1)", "\\left(x+1\\right)"],
		["2(x+1)", "2\\left(x+1\\right)"],
		["\\sin(x)", "\\sin x", "\\sin{x}", "\\sin\\left(x\\right)"],
		["e^{x}", "\\exponentialE^{x}", "\\mathrm{e}^{x}", "\\mathrm{e}^x"],
		["\\frac{1}{2}", "\\frac12", "\\dfrac{1}{2}"],
		["\\ln(x)", "\\ln x", "\\log(x)"],
	])("gives one Maxima for every spelling of the same thing (%s, ...)", (...spellings) => {
		const converted = spellings.map((latex) => latexToMaxima(latex));

		expect(new Set(converted).size).toBe(1);
	});

	it.each(allCases)(
		"writes %s with nothing but Maxima's arithmetic, so it cannot inject into STACK's question variables",
		(latex) => {
			// No statement separators, assignments, strings, markup or spaces.
			expect(latexToMaxima(latex)).toMatch(/^[0-9a-z%.+\-*/^()]+$/);
		},
	);

	it.each(allCases)("balances every parenthesis it writes for %s", (latex) => {
		let depth = 0;
		for (const character of latexToMaxima(latex)) {
			if (character === "(") {
				depth += 1;
			} else if (character === ")") {
				depth -= 1;
			}
			expect(depth).toBeGreaterThanOrEqual(0);
		}
		expect(depth).toBe(0);
	});

	it("gives the same Maxima each time for the same LaTeX", () => {
		for (const [latex] of allCases) {
			expect(latexToMaxima(latex)).toBe(latexToMaxima(latex));
		}
	});
});
