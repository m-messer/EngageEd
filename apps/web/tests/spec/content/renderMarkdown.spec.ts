import { describe, expect, it } from "vitest";
import { renderMarkdown } from "@/content/renderMarkdown";

// renderMarkdown turns question text (Markdown with maths) into the HTML that
// RichText puts in the page (ADR-005). These tests read its output back as a
// DOM, the way the browser will, rather than comparing strings.

/** Parses rendered HTML into a detached element so it can be queried. */
function parse(html: string): HTMLElement {
	const template = document.createElement("template");
	template.innerHTML = html;
	const container = document.createElement("div");
	container.append(template.content.cloneNode(true));
	return container;
}

function render(source: string, options?: { inline?: boolean }): HTMLElement {
	return parse(renderMarkdown(source, options));
}

/** Elements that must never come out of question text. */
const forbiddenElements = ["script", "iframe", "img", "object", "embed", "style", "link", "meta", "form", "input", "button", "b", "svg foreignObject"];

/** URL schemes that run code or smuggle a document. */
const unsafeUrl = /^\s*(javascript|data|vbscript):/i;

/** Every way the rendered tree could carry markup the author typed or run script. */
function expectNothingUnsafe(container: HTMLElement) {
	for (const selector of forbiddenElements) {
		expect(container.querySelector(selector), `no ${selector} element`).toBeNull();
	}
	for (const element of container.querySelectorAll("*")) {
		for (const attribute of element.attributes) {
			expect(attribute.name.toLowerCase().startsWith("on"), `${element.tagName} has no ${attribute.name} handler`).toBe(false);
			if (["href", "src", "xlink:href", "action", "formaction"].includes(attribute.name.toLowerCase())) {
				expect(attribute.value, `${element.tagName} ${attribute.name}`).not.toMatch(unsafeUrl);
			}
		}
	}
}

describe("renderMarkdown", () => {
	it("returns an HTML string synchronously", () => {
		const html = renderMarkdown("Hello");
		expect(typeof html).toBe("string");
		expect(parse(html).textContent).toContain("Hello");
	});

	it("is pure: the same source always gives the same HTML", () => {
		const source = "Find $x$ when $$x^2 = 4$$\n\n```python\nprint(1)\n```";
		expect(renderMarkdown(source)).toBe(renderMarkdown(source));
	});

	it("renders Markdown paragraphs, emphasis and lists", () => {
		const container = render("First **strong** and *emphasis*\n\n- one\n- two");
		expect(container.querySelectorAll("p").length).toBeGreaterThanOrEqual(1);
		expect(container.querySelector("strong")?.textContent).toBe("strong");
		expect(container.querySelector("em")?.textContent).toBe("emphasis");
		expect([...container.querySelectorAll("ul > li")].map((item) => item.textContent)).toEqual(["one", "two"]);
	});

	// Criterion 1: KaTeX, with MathML for screen readers.
	describe("maths", () => {
		it("renders inline $…$ maths with KaTeX and MathML, inside the paragraph", () => {
			const container = render("Solve $x^2 = 4$ for x.");
			const katex = container.querySelector("p .katex");
			expect(katex, "inline maths sits in the paragraph").not.toBeNull();
			expect(katex?.querySelector("math"), "MathML for screen readers").not.toBeNull();
			expect(container.querySelector(".katex-display")).toBeNull();
			expect(container.textContent).toContain("for x.");
		});

		it("renders display $$…$$ maths as a KaTeX display block with MathML", () => {
			const container = render("Evaluate\n\n$$\\int_0^1 x \\, dx$$\n\nand simplify.");
			const display = container.querySelector(".katex-display");
			expect(display).not.toBeNull();
			expect(display?.querySelector(".katex math")).not.toBeNull();
			expect(container.textContent).toContain("and simplify.");
		});

		it("does not leave the dollar signs of rendered maths as text", () => {
			const container = render("Let $y = 2$.");
			expect(container.querySelector(".katex")).not.toBeNull();
			expect(container.textContent).not.toContain("$y = 2$");
		});
	});

	// Criterion 5.
	describe("invalid and pathological TeX", () => {
		it("shows invalid TeX as its source marked as an error, and still renders the rest", () => {
			const container = render("Broken $\\frac{1$ but **after** still renders, and so does $x^2$.");
			const error = container.querySelector(".katex-error");
			expect(error, "KaTeX's error class marks the bad expression").not.toBeNull();
			expect(error?.textContent).toContain("\\frac{1");
			expect(container.querySelector("strong")?.textContent).toBe("after");
			expect(container.querySelectorAll(".katex").length, "the valid expression after it renders").toBeGreaterThanOrEqual(1);
		});

		it("bounds a self-expanding macro and returns quickly", () => {
			const started = performance.now();
			const container = render("Before $\\def\\a{\\a\\a}\\a$ after.");
			const elapsed = performance.now() - started;
			expect(elapsed).toBeLessThan(1000);
			expect(container.querySelector(".katex-error")).not.toBeNull();
			expect(container.textContent).toContain("after.");
		});

		it("bounds deeply nested macro expansion and returns quickly", () => {
			const definitions = "\\def\\b{\\a\\a\\a\\a\\a\\a\\a\\a\\a\\a}\\def\\c{\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b}\\def\\d{\\c\\c\\c\\c\\c\\c\\c\\c\\c\\c}";
			const started = performance.now();
			const container = render(`$$\\def\\a{x}${definitions}\\d\\d\\d\\d\\d\\d\\d\\d\\d\\d$$\n\nStill here.`);
			const elapsed = performance.now() - started;
			expect(elapsed).toBeLessThan(1000);
			expect(container.textContent).toContain("Still here.");
		});

		it("caps the size of a huge rule so it cannot blow up the layout", () => {
			const container = render("$\\rule{100000em}{100000em}$");
			expect(container.querySelector(".katex"), "the rule rendered with KaTeX").not.toBeNull();
			// Sizes live in style, width and height attributes; the TeX annotation keeps the source as text.
			const sizes: number[] = [];
			for (const element of container.querySelectorAll("*")) {
				for (const name of ["style", "width", "height"]) {
					const value = element.getAttribute(name) ?? "";
					for (const match of value.matchAll(/(-?\d+(?:\.\d+)?)em/g)) {
						sizes.push(Math.abs(Number(match[1])));
					}
				}
			}
			expect(Math.max(0, ...sizes)).toBeLessThan(1000);
		});
	});

	// Criterion 4: nothing executes and no element outside the allow-list reaches the DOM.
	describe("unsafe input", () => {
		it.each([
			["a script tag", "<script>alert(1)</script>"],
			["an image with onerror", "<img src=x onerror=alert(1)>"],
			["a javascript: Markdown link", "[x](javascript:alert(1))"],
			["a javascript: link with odd case and spacing", "[x]( JaVaScRiPt:alert(1))"],
			["a vbscript: Markdown link", "[x](vbscript:msgbox(1))"],
			["a data: Markdown link", "[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)"],
			["KaTeX \\href to javascript:", "$\\href{javascript:alert(1)}{x}$"],
			["KaTeX \\url to javascript:", "$\\url{javascript:alert(1)}$"],
			["KaTeX \\includegraphics", "$\\includegraphics{http://example.org/x.png}$"],
			["an iframe", "<iframe src=\"https://example.org\"></iframe>"],
			["a raw data: anchor", "<a href=\"data:text/html,<script>alert(1)</script>\">x</a>"],
			["raw bold", "<b>bold</b>"],
			["an svg with onload", "<svg onload=alert(1)><circle r=1 /></svg>"],
			["a style tag", "<style>body { display: none }</style>"],
			["a script inside a list item", "- <script>alert(1)</script>"],
			["a script inside a code span", "`<script>alert(1)</script>`"],
		])("renders %s harmlessly", (_name, source) => {
			expectNothingUnsafe(render(source));
		});

		it.each([
			["a script tag", "<script>alert(1)</script>"],
			["an image with onerror", "<img src=x onerror=alert(1)>"],
			["raw bold", "<b>bold</b>"],
			["an iframe", "<iframe></iframe>"],
		])("shows %s as the text that was typed", (_name, source) => {
			expect(render(source).textContent).toContain(source);
		});

		it("drops the javascript: target from a KaTeX \\href, leaving no link", () => {
			const container = render("$\\href{javascript:alert(1)}{x}$");
			expect(container.querySelector("a")).toBeNull();
		});

		it("is just as safe in inline mode", () => {
			for (const source of ["<script>alert(1)</script>", "<img src=x onerror=alert(1)>", "[x](javascript:alert(1))", "$\\href{javascript:alert(1)}{x}$", "<b>bold</b>"]) {
				const container = render(source, { inline: true });
				expectNothingUnsafe(container);
				expect(container.querySelector("a")).toBeNull();
			}
		});
	});

	describe("links", () => {
		it.each([
			["https", "[the course page](https://example.org/course)", "https://example.org/course"],
			["http", "[the old page](http://example.org/old)", "http://example.org/old"],
			["mailto", "[email me](mailto:ada@example.org)", "mailto:ada@example.org"],
		])("keeps a %s link and opens it in a new tab without an opener", (_scheme, source, href) => {
			const link = render(source).querySelector("a");
			expect(link).not.toBeNull();
			expect(link?.getAttribute("href")).toBe(href);
			expect(link?.getAttribute("target")).toBe("_blank");
			const rel = (link?.getAttribute("rel") ?? "").split(/\s+/);
			expect(rel).toContain("noopener");
			expect(rel).toContain("noreferrer");
		});

		it("drops a link to any other scheme but keeps its text", () => {
			const container = render("[the file](ftp://example.org/file.txt)");
			for (const link of container.querySelectorAll("a")) {
				expect(link.getAttribute("href") ?? "").not.toMatch(/^ftp:/i);
			}
			expect(container.textContent).toContain("the file");
		});
	});

	describe("images", () => {
		it("does not render an image, and shows its alt text instead", () => {
			const container = render("![a right-angled triangle](http://example.org/triangle.png)");
			expect(container.querySelector("img")).toBeNull();
			expect(container.textContent).toContain("a right-angled triangle");
		});
	});

	// Criterion 2: here code is plain and escaped; RichText highlights it later.
	describe("fenced code", () => {
		it("renders a fenced block as pre > code with its language class, escaped", () => {
			const container = render("```python\nprint('<b>hi</b>')\n```");
			const code = container.querySelector("pre > code");
			expect(code).not.toBeNull();
			expect(code?.classList.contains("language-python")).toBe(true);
			expect(code?.textContent).toBe("print('<b>hi</b>')\n");
			expect(container.querySelector("b")).toBeNull();
		});

		it("renders an unlisted language as a plain pre > code block", () => {
			const container = render("```brainfuck\n++[>+<-]\n```");
			const code = container.querySelector("pre > code");
			expect(code?.textContent).toBe("++[>+<-]\n");
		});

		it("renders a block without a language as a plain pre > code block", () => {
			const container = render("```\nplain text\n```");
			expect(container.querySelector("pre > code")?.textContent).toBe("plain text\n");
		});

		it("does not render maths inside code", () => {
			const container = render("```python\ncost = '$5' + '$6'\n```\n\nand `$x$` inline");
			expect(container.querySelector(".katex")).toBeNull();
			expect(container.querySelector("pre > code")?.textContent).toContain("'$5' + '$6'");
		});
	});

	// Criterion 3's rendering half: an MCQ option is inline Markdown only (ADR-005).
	describe("inline mode", () => {
		it("renders emphasis, inline code and maths without a paragraph", () => {
			const container = render("**Yes**, `x` and $\\frac12$", { inline: true });
			expect(container.querySelector("p")).toBeNull();
			expect(container.querySelector("strong")?.textContent).toBe("Yes");
			expect(container.querySelector("code")?.textContent).toBe("x");
			expect(container.querySelector(".katex math")).not.toBeNull();
		});

		it("renders display maths inline, without a display block", () => {
			const container = render("$$x^2$$", { inline: true });
			expect(container.querySelector(".katex")).not.toBeNull();
			expect(container.querySelector(".katex-display")).toBeNull();
		});

		it("never produces block elements", () => {
			const container = render("# Heading\n\n- item\n\n> quote\n\n```python\nprint(1)\n```\n\n$$y$$", { inline: true });
			for (const block of ["p", "pre", "h1", "ul", "ol", "li", "blockquote", "div", "table", ".katex-display"]) {
				expect(container.querySelector(block), `no ${block}`).toBeNull();
			}
		});
	});
});
