import { describe, expect, it } from "vitest";
import { renderMarkdown } from "@/content/renderMarkdown";

// A prompt sits under the page's own headings, so a Markdown heading in it
// must not add to the page's outline. It stays emphasised text instead.

function parse(html: string): HTMLElement {
	const container = document.createElement("div");
	container.innerHTML = html;
	return container;
}

describe("renderMarkdown's headings", () => {
	it.each([
		["an ATX heading", "# Kinematics\n\nFind $v$."],
		["a level-three heading", "### Kinematics"],
		["a setext heading", "Kinematics\n=========="],
	])("renders %s as bold text, not a heading", (_description, source) => {
		const container = parse(renderMarkdown(source));

		expect(container.querySelector("h1, h2, h3, h4, h5, h6")).toBeNull();
		expect(container.querySelector("p strong")?.textContent).toBe("Kinematics");
	});
});
