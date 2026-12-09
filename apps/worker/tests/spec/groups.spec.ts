import { describe, expect, it } from "vitest";
import { sameLatex } from "../../src/groups";

// What the live spec does not show about the fast path's comparison of two
// answers' LaTeX (ADR-013): whitespace is ignored, except where it ends a
// command, since removing it there would make a different command.
describe("sameLatex", () => {
	it("ignores spaces, tabs and line breaks between symbols", () => {
		expect(sameLatex("2x + 2", "2x+2")).toBe(true);
		expect(sameLatex(" 2\tx\n+2 ", "2x+2")).toBe(true);
	});

	it("tells different answers apart", () => {
		expect(sameLatex("2x+2", "2x+3")).toBe(false);
		expect(sameLatex("x^2", "x^{2}")).toBe(false);
	});

	it("keeps the space that ends a command before a letter, however wide it is", () => {
		expect(sameLatex("\\cdot x", "\\cdotx")).toBe(false);
		expect(sameLatex("2\\cdot   x", "2 \\cdot x")).toBe(true);
	});

	it("ignores the space after a command before anything that is not a letter", () => {
		expect(sameLatex("\\pi 2", "\\pi2")).toBe(true);
		expect(sameLatex("\\frac {1}{2}", "\\frac{1}{2}")).toBe(true);
	});
});
