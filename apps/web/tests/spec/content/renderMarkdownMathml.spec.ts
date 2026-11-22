import katex from "katex";
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "@/content/renderMarkdown";
import { speakMathml } from "@/content/speech";

// KaTeX wraps its MathML in <semantics> with the TeX source in an
// <annotation>. The sanitiser must not leave that source behind as stray
// text inside the <math>, where a browser would read it out.

function renderedMath(source: string): Element | null {
	const container = document.createElement("div");
	container.innerHTML = renderMarkdown(source);
	return container.querySelector("math");
}

describe("renderMarkdown's MathML", () => {
	it.each([
		["inline", "Is $\\frac12$ smaller?"],
		["display", "Evaluate\n\n$$\\sqrt{x}$$"],
	])("leaves no TeX source as text in %s maths", (_description, source) => {
		const math = renderedMath(source);

		expect(math).not.toBeNull();
		expect(math?.textContent).not.toContain("\\");
	});

	it("is spoken as KaTeX's own MathML is", async () => {
		const math = renderedMath("$\\frac12$");
		const template = document.createElement("template");
		template.innerHTML = katex.renderToString("\\frac12", { output: "mathml" });
		const original = template.content.querySelector("math");

		const serialise = (element: Element | null) => new XMLSerializer().serializeToString(element ?? document.createElement("math"));
		const speech = await speakMathml(serialise(math));
		expect(speech).not.toBeNull();
		expect(speech).toBe(await speakMathml(serialise(original)));
	});
});
