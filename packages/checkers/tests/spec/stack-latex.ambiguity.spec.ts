import { describe, expect, it } from "vitest";
import { CheckerRejectedError } from "../../src/errors.js";
import { latexToMaxima } from "../../src/stack-latex.js";

/**
 * LaTeX the converter could read in more than one way. Guessing would mark
 * some students wrong, so each is rejected and the answer is "could not
 * check" instead.
 */

describe("latexToMaxima, a number written straight after another factor", () => {
	it.each([
		["a digit after a letter", "x2"],
		["a digit after a parenthesis", "(x+1)2"],
		["two numbers apart", "2 3"],
		["a digit after a one-character exponent", "x^23"],
		["a two-digit exponent without braces", "x^10"],
		["a digit after a fraction's one-character parts", "\\frac12 3"],
		["a decimal point with no digit before it", ".5"],
		["a decimal point with no digit after it", "3."],
		["two decimal points", "1.2.3"],
	])("rejects %s", (_label, latex) => {
		expect(() => latexToMaxima(latex)).toThrow(CheckerRejectedError);
	});
});

describe("latexToMaxima, signs", () => {
	it.each([
		["a minus straight after a plus", "2+-x"],
		["a minus straight after a times", "2\\cdot -x"],
		["a leading plus", "+x"],
	])("rejects %s", (_label, latex) => {
		expect(() => latexToMaxima(latex)).toThrow(CheckerRejectedError);
	});
});

describe("latexToMaxima, fences", () => {
	it.each([
		["a fence closed by a parenthesis", "\\left(x+1)"],
		["a parenthesis closed by a fence", "(x+1\\right)"],
		["square brackets", "\\left[x\\right]"],
		["an empty pair of parentheses", "()"],
	])("rejects %s", (_label, latex) => {
		expect(() => latexToMaxima(latex)).toThrow(CheckerRejectedError);
	});
});

describe("latexToMaxima, powers and fractions", () => {
	it.each([
		["a power of a power", "x^2^3"],
		["an exponent of a bare minus", "x^-1"],
		["a group in braces on its own", "{x+1}"],
		["a product straight after a division sign", "6\\div 2x"],
	])("rejects %s", (_label, latex) => {
		expect(() => latexToMaxima(latex)).toThrow(CheckerRejectedError);
	});

	it("reads a one-character exponent as just that character", () => {
		expect(latexToMaxima("x^2y")).toBe("x^(2)*y");
	});

	it("reads a fraction's one-character parts as just those characters", () => {
		expect(latexToMaxima("\\frac1x")).toBe("(1)/(x)");
	});
});

describe("latexToMaxima, letters", () => {
	it("rejects capital letters, which the supported set leaves out", () => {
		expect(() => latexToMaxima("X")).toThrow(CheckerRejectedError);
	});
});
