import { describe, expect, it } from "vitest";
import { renderMarkdown } from "@/content/renderMarkdown";

// Invalid TeX shows its source marked as an error (ADR-005). The mark must not
// be colour alone, so a screen reader hears that the maths is invalid.

function parse(html: string): HTMLElement {
	const container = document.createElement("div");
	container.innerHTML = html;
	return container;
}

describe("renderMarkdown's invalid maths", () => {
	it.each([
		["inline", "Broken $\\frac{1$ here."],
		["display", "Broken\n\n$$\\frac{1$$"],
	])("starts %s invalid TeX with a visually hidden \"Invalid maths: \"", (_description, source) => {
		const error = parse(renderMarkdown(source)).querySelector(".katex-error");

		const prefix = error?.firstElementChild;
		expect(prefix?.classList.contains("d-sr-only")).toBe(true);
		expect(prefix?.textContent).toBe("Invalid maths: ");
		expect(error?.textContent?.trim()).toBe("Invalid maths: \\frac{1");
	});

	it("marks invalid TeX in an option too", () => {
		const error = parse(renderMarkdown("$\\frac{1$", { inline: true })).querySelector(".katex-error");

		expect(error?.textContent).toBe("Invalid maths: \\frac{1");
	});
});
