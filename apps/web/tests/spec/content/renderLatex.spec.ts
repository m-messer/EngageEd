import { describe, expect, it } from "vitest";
import { renderLatex } from "@/content/renderMarkdown";

// renderLatex renders one LaTeX expression for MathsLatex (ADR-005, F12) with
// the KaTeX options and the sanitiser question text uses, so a student's maths
// and an instructor's prompt can never be rendered under different rules.

function parse(html: string): HTMLElement {
	const container = document.createElement("div");
	container.innerHTML = html;
	return container;
}

describe("renderLatex", () => {
	it("renders the whole string as one inline expression", () => {
		const html = parse(renderLatex("*a* + b"));

		expect(html.querySelectorAll(".katex")).toHaveLength(1);
		expect(html.querySelector(".katex-display")).toBeNull();
		expect(html.querySelector("em")).toBeNull();
	});

	it("renders display maths when asked", () => {
		expect(parse(renderLatex("x^2", { display: true })).querySelector(".katex-display")).not.toBeNull();
	});

	it("marks invalid maths in words, as question text does", () => {
		const error = parse(renderLatex("\\frac{1")).querySelector(".katex-error");

		expect(error?.textContent?.trim()).toBe("Invalid maths: \\frac{1");
	});

	it("drops the TeX source annotation, as question text does", () => {
		const html = parse(renderLatex("x^2"));

		expect(html.querySelector("annotation")).toBeNull();
		expect(html.querySelector("math")?.textContent).not.toContain("x^2");
	});

	it.each(["", "  \n "])("renders nothing for %j", (latex) => {
		expect(renderLatex(latex)).toBe("");
	});
});
