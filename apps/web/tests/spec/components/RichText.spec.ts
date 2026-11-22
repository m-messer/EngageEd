import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import RichText from "../../../src/components/RichText.vue";

// RichText is the one component that renders question text (ADR-005): it puts
// renderMarkdown's HTML in the page and then colours fenced code with Shiki.

const vuetify = createVuetify({ components, directives });

let mounted: VueWrapper | undefined;

function mountRichText(props: { source: string, inline?: boolean, tag?: string }) {
	mounted = mount(RichText, { props, global: { plugins: [vuetify] }, attachTo: document.body });
	return mounted;
}

afterEach(() => {
	mounted?.unmount();
	mounted = undefined;
});

/** Shiki loads asynchronously; this waits until the wrapper has n highlighted blocks. */
async function waitForHighlighted(wrapper: VueWrapper, count = 1) {
	await vi.waitFor(() => {
		expect(wrapper.element.querySelectorAll("pre.shiki").length).toBeGreaterThanOrEqual(count);
	}, { timeout: 10_000, interval: 20 });
}

/** Lets any highlighting still in flight finish, so stale results would show. */
async function letPendingWorkFinish() {
	for (let round = 0; round < 10; round++) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** The keyboard-focusable box around `element`: itself or its nearest ancestor with tabindex 0. */
function scrollBoxOf(element: Element, root: Element): HTMLElement | null {
	let current: Element | null = element;
	while (current) {
		if (current.getAttribute("tabindex") === "0") {
			return current as HTMLElement;
		}
		if (current === root) {
			return null;
		}
		current = current.parentElement;
	}
	return null;
}

/** The accessible name given by aria-label or aria-labelledby. */
function accessibleName(element: HTMLElement): string {
	const label = element.getAttribute("aria-label");
	if (label) {
		return label.trim();
	}
	const labelledBy = element.getAttribute("aria-labelledby");
	if (labelledBy) {
		return labelledBy
			.split(/\s+/)
			.map((id) => element.ownerDocument.getElementById(id)?.textContent ?? element.querySelector(`#${CSS.escape(id)}`)?.textContent ?? "")
			.join(" ")
			.trim();
	}
	return "";
}

/**
 * A focusable box needs a role that may carry a name; a bare div or pre with
 * aria-label has none, and axe reports the label as prohibited.
 */
function expectNameableRole(element: HTMLElement) {
	const role = element.getAttribute("role");
	const nameable = ["region", "group", "figure"].includes(role ?? "") || (!role && ["FIGURE", "SECTION"].includes(element.tagName));
	expect(nameable, `${element.tagName} role=${role} can carry an accessible name`).toBe(true);
}

/** Checks criterion 6's box: focusable, labelled, and holding the content. */
function expectScrollBox(content: Element, root: Element) {
	const box = scrollBoxOf(content, root);
	expect(box, "a keyboard-focusable box (tabindex 0) around the content").not.toBeNull();
	expect(accessibleName(box as HTMLElement), "the box has an accessible name").not.toBe("");
	expectNameableRole(box as HTMLElement);
}

describe("RichText", () => {
	test("renders Markdown in a div by default", () => {
		const wrapper = mountRichText({ source: "Which is **largest**?" });

		expect(wrapper.element.tagName).toBe("DIV");
		expect(wrapper.find("p").exists()).toBe(true);
		expect(wrapper.get("strong").text()).toBe("largest");
	});

	test("renders inline Markdown in a span, without paragraphs, when inline", () => {
		const wrapper = mountRichText({ source: "**Yes** and $x$", inline: true });

		expect(wrapper.element.tagName).toBe("SPAN");
		expect(wrapper.find("p").exists()).toBe(false);
		expect(wrapper.get("strong").text()).toBe("Yes");
		expect(wrapper.find(".katex").exists()).toBe(true);
	});

	test("renders into the element named by tag", () => {
		const wrapper = mountRichText({ source: "Hello", tag: "section" });

		expect(wrapper.element.tagName).toBe("SECTION");
		expect(wrapper.text()).toContain("Hello");
	});

	// Criterion 1.
	test("renders inline and display maths with KaTeX and MathML", () => {
		const wrapper = mountRichText({ source: "If $x^2 = 4$ then\n\n$$x = \\pm 2$$" });

		expect(wrapper.findAll(".katex").length).toBeGreaterThanOrEqual(2);
		expect(wrapper.find(".katex-display").exists()).toBe(true);
		expect(wrapper.findAll(".katex math").length).toBeGreaterThanOrEqual(2);
	});

	// Criterion 2.
	test("highlights a Python block once the highlighter loads, keeping its text", async () => {
		const code = "def square(x):\n    return x * x";
		const wrapper = mountRichText({ source: `Read this:\n\n\`\`\`python\n${code}\n\`\`\`` });

		const plain = wrapper.element.querySelector("pre > code.language-python");
		expect(plain, "the plain block shows before the highlighter has loaded").not.toBeNull();
		expect(plain?.textContent?.replace(/\n$/, "")).toBe(code);

		await waitForHighlighted(wrapper);
		const highlighted = wrapper.element.querySelector("pre.shiki") as HTMLElement;
		expect(highlighted.textContent?.replace(/\n$/, "")).toBe(code);
		expect(highlighted.querySelectorAll("span[style]").length, "coloured tokens").toBeGreaterThan(1);
		expect(wrapper.text()).toContain("Read this:");
	});

	test("leaves a block in an unlisted language as a plain pre", async () => {
		const wrapper = mountRichText({
			source: "```python\nprint(1)\n```\n\n```brainfuck\n++[>+<-]\n```",
		});

		await waitForHighlighted(wrapper);
		await letPendingWorkFinish();
		const blocks = [...wrapper.element.querySelectorAll("pre")];
		expect(blocks).toHaveLength(2);
		const plain = blocks.find((block) => block.textContent?.includes("++[>+<-]")) as HTMLElement;
		expect(plain.classList.contains("shiki")).toBe(false);
		expect(plain.querySelector("code")?.textContent?.replace(/\n$/, "")).toBe("++[>+<-]");
	});

	test("leaves a block without a language as a plain pre", async () => {
		const wrapper = mountRichText({ source: "```\nno language\n```" });

		await letPendingWorkFinish();
		const block = wrapper.get("pre");
		expect(block.classes()).not.toContain("shiki");
		expect(block.text()).toBe("no language");
	});

	test("highlights every listed block in the source", async () => {
		const wrapper = mountRichText({
			source: "```python\nx = 1\n```\n\nthen\n\n```sql\nSELECT 1;\n```",
		});

		await waitForHighlighted(wrapper, 2);
		expect(wrapper.element.querySelectorAll("pre.shiki")).toHaveLength(2);
	});

	// Criterion 6: long content scrolls inside its own keyboard-reachable box.
	describe("scroll boxes", () => {
		test("puts a code block in a focusable, labelled box, before and after highlighting", async () => {
			const wrapper = mountRichText({ source: "```python\nprint('a very long line of code that will not fit on a phone screen at all')\n```" });

			await flushPromises();
			expectScrollBox(wrapper.get("pre").element, wrapper.element);
			await waitForHighlighted(wrapper);
			expectScrollBox(wrapper.get("pre.shiki").element, wrapper.element);
		});

		test("puts a plain code block in a focusable, labelled box too", async () => {
			const wrapper = mountRichText({ source: "```brainfuck\n++++++++++[>+++++++>++++++++++>+++>+<<<<-]\n```" });

			await flushPromises();
			expectScrollBox(wrapper.get("pre").element, wrapper.element);
		});

		test("makes display maths a focusable, labelled box", async () => {
			const wrapper = mountRichText({ source: "$$\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2} + a + b + c + d + e + f + g + h$$" });

			await flushPromises();
			expectScrollBox(wrapper.get(".katex-display").element, wrapper.element);
		});

		test("does not make inline maths a tab stop", async () => {
			const wrapper = mountRichText({ source: "Just $x$ here." });

			await flushPromises();
			expect(scrollBoxOf(wrapper.get(".katex").element, wrapper.element)).toBeNull();
			expect(wrapper.element.querySelector("[tabindex='0']")).toBeNull();
		});

		test("gives each block its own box", async () => {
			const wrapper = mountRichText({ source: "```\none\n```\n\n$$y$$\n\n```\ntwo\n```" });

			await flushPromises();
			const boxes = [...wrapper.element.querySelectorAll("pre"), ...wrapper.element.querySelectorAll(".katex-display")]
				.map((element) => scrollBoxOf(element, wrapper.element));
			expect(boxes.every((box) => box !== null)).toBe(true);
			expect(new Set(boxes).size).toBe(3);
		});
	});

	describe("when the source changes", () => {
		test("re-renders the new text", async () => {
			const wrapper = mountRichText({ source: "First $a$" });

			await wrapper.setProps({ source: "Second **b**" });
			expect(wrapper.text()).toContain("Second");
			expect(wrapper.text()).not.toContain("First");
			expect(wrapper.get("strong").text()).toBe("b");
			expect(wrapper.find(".katex").exists()).toBe(false);
		});

		test("highlights the new code block", async () => {
			const wrapper = mountRichText({ source: "```python\nold = 1\n```" });
			await waitForHighlighted(wrapper);

			await wrapper.setProps({ source: "```javascript\nconst fresh = 2;\n```" });
			await vi.waitFor(() => {
				expect(wrapper.element.querySelector("pre.shiki")?.textContent).toContain("const fresh = 2;");
			}, { timeout: 10_000, interval: 20 });
			expect(wrapper.text()).not.toContain("old = 1");
		});

		test("never shows a stale highlight from a source replaced before it loaded", async () => {
			const wrapper = mountRichText({ source: "```python\nprint('first')\n```" });

			await wrapper.setProps({ source: "```python\nprint('second')\n```" });
			await waitForHighlighted(wrapper);
			await letPendingWorkFinish();
			expect(wrapper.text()).toContain("print('second')");
			expect(wrapper.text()).not.toContain("print('first')");
			expect(wrapper.element.querySelectorAll("pre")).toHaveLength(1);
		});

		test("does not leave the old code's highlight on a block that is now unlisted", async () => {
			const wrapper = mountRichText({ source: "```python\nprint('first')\n```" });

			await wrapper.setProps({ source: "```brainfuck\n+++\n```" });
			await letPendingWorkFinish();
			await letPendingWorkFinish();
			expect(wrapper.element.querySelector("pre.shiki")).toBeNull();
			expect(wrapper.text()).not.toContain("print('first')");
			expect(wrapper.get("pre").text()).toBe("+++");
		});
	});

	// Criterion 4, through the component.
	test("shows unsafe input as text, with no script, image or javascript: link", async () => {
		const source = "<script>alert(1)</script> <img src=x onerror=alert(1)> [x](javascript:alert(1)) $\\href{javascript:alert(1)}{y}$";
		const wrapper = mountRichText({ source });

		await letPendingWorkFinish();
		expect(wrapper.find("script").exists()).toBe(false);
		expect(wrapper.find("img").exists()).toBe(false);
		expect(wrapper.find("a").exists()).toBe(false);
		for (const element of wrapper.element.querySelectorAll("*")) {
			for (const attribute of element.attributes) {
				expect(attribute.name.toLowerCase().startsWith("on"), `${element.tagName} has no ${attribute.name} handler`).toBe(false);
			}
		}
		expect(wrapper.text()).toContain("<script>alert(1)</script>");
	});
});
