import { describe, expect, it } from "vitest";
import { renderMarkdown } from "@/content/renderMarkdown";

// Prompts written before F9 are plain lines, and authors expect a line break
// to stay a line break, so a single newline is not joined into the paragraph.

function parse(html: string): HTMLElement {
	const container = document.createElement("div");
	container.innerHTML = html;
	return container;
}

describe("renderMarkdown's line breaks", () => {
	it("keeps a single line break in a prompt", () => {
		const container = parse(renderMarkdown("First line\nSecond line"));

		expect(container.querySelectorAll("p")).toHaveLength(1);
		expect(container.querySelectorAll("p br")).toHaveLength(1);
	});

	it("still starts a new paragraph after a blank line", () => {
		const container = parse(renderMarkdown("First paragraph\n\nSecond paragraph"));

		expect(container.querySelectorAll("p")).toHaveLength(2);
		expect(container.querySelector("br")).toBeNull();
	});
});
