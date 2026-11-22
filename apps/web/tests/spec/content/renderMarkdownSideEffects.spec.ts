import DOMPurify from "dompurify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderMarkdown } from "@/content/renderMarkdown";

// renderMarkdown runs on every keystroke in the editor's preview, so it must
// not change shared state or fill the console.

afterEach(() => {
	vi.restoreAllMocks();
});

describe("renderMarkdown's side effects", () => {
	it("leaves the shared DOMPurify instance without its link hook", () => {
		renderMarkdown("[site](https://example.org)");

		const container = document.createElement("div");
		container.innerHTML = DOMPurify.sanitize("<a href=\"https://example.org\">site</a>");
		expect(container.querySelector("a")?.hasAttribute("target")).toBe(false);
	});

	it("does not warn about TeX that LaTeX itself would refuse", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const html = renderMarkdown("Is $é = 1$ or $\\text{\\\\}$ fine?");

		expect(html).toContain("katex");
		expect(warn).not.toHaveBeenCalled();
	});
});
