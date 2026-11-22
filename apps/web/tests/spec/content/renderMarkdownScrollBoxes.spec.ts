import { describe, expect, it } from "vitest";
import { renderMarkdown } from "@/content/renderMarkdown";

// Anything that cannot wrap sits in its own labelled scroll box, so a long
// line scrolls there instead of widening a 360px phone's page.

function parse(html: string): HTMLElement {
	const container = document.createElement("div");
	container.innerHTML = html;
	return container;
}

function expectScrollBox(element: Element | null | undefined, label: string) {
	const box = element?.parentElement;
	expect(box?.classList.contains("rich-text-scroll")).toBe(true);
	expect(box?.getAttribute("role")).toBe("group");
	expect(box?.getAttribute("tabindex")).toBe("0");
	expect(box?.getAttribute("aria-label")).toBe(label);
}

describe("renderMarkdown's scroll boxes", () => {
	it("puts indented code in a scroll box labelled Code", () => {
		const container = parse(renderMarkdown(`Run this:\n\n    print("${"a".repeat(200)}")\n\nThen answer.`));

		const block = container.querySelector("pre");
		expectScrollBox(block, "Code");
		expect(block?.querySelector("code")?.textContent).toContain("print(");
		expect(container.textContent).toContain("Then answer.");
	});

	it("puts a table in a scroll box labelled Table", () => {
		const container = parse(renderMarkdown("| x | y |\n| - | - |\n| 1 | 2 |\n\nAfter."));

		const table = container.querySelector("table");
		expectScrollBox(table, "Table");
		expect([...table?.querySelectorAll("td") ?? []].map((cell) => cell.textContent)).toEqual(["1", "2"]);
		expect(container.textContent).toContain("After.");
	});
});
