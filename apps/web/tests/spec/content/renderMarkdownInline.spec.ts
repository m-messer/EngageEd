import { describe, expect, it } from "vitest";
import { renderMarkdown } from "@/content/renderMarkdown";

// An MCQ option is the label of a radio or checkbox, so it is inline Markdown
// with emphasis, inline code and inline maths only (ADR-005). A link would put
// a second interactive control inside the label.

function renderInline(source: string): HTMLElement {
	const container = document.createElement("span");
	container.innerHTML = renderMarkdown(source, { inline: true });
	return container;
}

describe("renderMarkdown's inline mode", () => {
	it.each([
		["a Markdown link", "See [the site](https://example.org)", "See [the site](https://example.org)"],
		["an autolink", "See <https://example.org>", "See <https://example.org>"],
	])("renders %s as text, not a link", (_description, source, text) => {
		const container = renderInline(source);

		expect(container.querySelector("a")).toBeNull();
		expect(container.textContent).toBe(text);
	});

	it("still renders emphasis, inline code and maths", () => {
		const container = renderInline("*one* `two` $x$");

		expect(container.querySelector("em")?.textContent).toBe("one");
		expect(container.querySelector("code")?.textContent).toBe("two");
		expect(container.querySelector(".katex")).not.toBeNull();
	});
});
