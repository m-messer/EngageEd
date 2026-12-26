import { CheckerRejectedError } from "@engageed/plugin-sdk/server";
import { describe, expect, it } from "vitest";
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
		expect(latexToMaxima("\\frac1x")).toBe("((1)/(x))");
	});
});

describe("latexToMaxima, functions without brackets", () => {
	it.each([
		["a product as the argument", "\\sin 2x"],
		["a run of letters as the argument", "\\sin xy"],
		["an explicit product after the argument", "\\sin x\\cdot y"],
		["a power of the function's name", "\\sin^2 x"],
		["no argument", "\\sin"],
		["a function as a variable", "\\sin+1"],
	])("rejects %s", (_label, latex) => {
		expect(() => latexToMaxima(latex)).toThrow(CheckerRejectedError);
	});

	it.each([
		["\\sin x^2", "sin(x^(2))"],
		["\\sin x\\cos x", "sin(x)*cos(x)"],
		["\\sin(x)^2", "sin(x)^(2)"],
		["2\\sin x", "2*sin(x)"],
		["\\sin\\sin x", "sin(sin(x))"],
	])("reads %s as %s", (latex, maxima) => {
		expect(latexToMaxima(latex)).toBe(maxima);
	});
});

describe("latexToMaxima, roots and constants", () => {
	it.each([
		["\\sqrt x", "sqrt(x)"],
		["\\sqrt[n]{x}", "((x)^(1/(n)))"],
		["x^e", "x^(%e)"],
		["x^\\pi", "x^(%pi)"],
		["\\mathrm{i}", "%i"],
	])("reads %s as %s", (latex, maxima) => {
		expect(latexToMaxima(latex)).toBe(maxima);
	});

	it.each([
		["upright text of more than one letter", "\\mathrm{xy}"],
		["a root with an empty index", "\\sqrt[]{x}"],
		["a root with an unclosed index", "\\sqrt[3{x}"],
	])("rejects %s", (_label, latex) => {
		expect(() => latexToMaxima(latex)).toThrow(CheckerRejectedError);
	});
});

describe("latexToMaxima, letters", () => {
	it.each([
		["A", "A"],
		["IR", "I*R"],
		["2Ax", "2*A*x"],
		["V^{2}", "V^(2)"],
		["\\mathrm{N}", "N"],
	])("reads the capital letters in %s as variables of their own", (latex, maxima) => {
		expect(latexToMaxima(latex)).toBe(maxima);
	});

	it.each(["E", "I"])("reads %s as a variable, never as Euler's number or the imaginary unit", (letter) => {
		expect(latexToMaxima(letter)).toBe(letter);
	});
});

describe("latexToMaxima, nesting", () => {
	it("rejects brackets nested deeper than any answer needs, rather than running out of stack", () => {
		const deep = `${"(".repeat(20_000)}x${")".repeat(20_000)}`;

		expect(() => latexToMaxima(deep)).toThrow(CheckerRejectedError);
	});

	it("rejects functions applied to functions deeper than any answer needs", () => {
		expect(() => latexToMaxima(`${"\\sin ".repeat(20_000)}x`)).toThrow(CheckerRejectedError);
	});

	it("reads brackets nested a few levels deep", () => {
		expect(latexToMaxima("((((x))))")).toBe("((((x))))");
	});
});
