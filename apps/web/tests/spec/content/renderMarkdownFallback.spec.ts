import katex from "katex";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderMarkdown } from "@/content/renderMarkdown";

// With throwOnError off KaTeX reports bad TeX itself, but anything else it
// throws must still leave the expression's source on show, marked as an
// error, and the rest of the question rendered.

afterEach(() => {
	vi.restoreAllMocks();
});

describe("renderMarkdown when KaTeX throws", () => {
	it("shows the expression's escaped source as invalid maths and renders the rest", () => {
		vi.spyOn(katex, "renderToString").mockImplementation(() => {
			throw new Error("KaTeX failed");
		});
		const container = document.createElement("div");

		container.innerHTML = renderMarkdown("Is $a<b$ and **this** fine?");

		const error = container.querySelector(".katex-error");
		expect(error?.textContent).toBe("Invalid maths: a<b");
		expect(error?.querySelector(".d-sr-only")?.textContent).toBe("Invalid maths: ");
		expect(container.querySelector("strong")?.textContent).toBe("this");
	});
});
