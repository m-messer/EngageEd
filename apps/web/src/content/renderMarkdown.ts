import markdownItKatex from "@vscode/markdown-it-katex";
import createDOMPurify from "dompurify";
import katex, { type KatexOptions } from "katex";
import MarkdownIt from "markdown-it";

// Question text is Markdown with maths (ADR-005). This module turns it into
// sanitised HTML for RichText, synchronously; RichText colours fenced code
// with Shiki afterwards. It also renders one LaTeX expression, never Markdown,
// for MathsLatex, under the same KaTeX options and sanitiser.

/**
 * KaTeX never throws on bad input, never trusts a command that could make a
 * link or a request, and caps sizes (in em) and macro expansions so a
 * pathological expression cannot freeze a phone. It renders TeX that LaTeX
 * would refuse without warning in the console, which the editor's preview
 * would otherwise fill on every keystroke.
 */
const katexOptions: KatexOptions = {
	throwOnError: false,
	trust: false,
	strict: "ignore",
	maxSize: 20,
	maxExpand: 1000,
	output: "htmlAndMathml",
};

const allowedLink = /^(https?:|mailto:)/i;

const { escapeHtml } = new MarkdownIt().utils;

/**
 * The opening tag of a box that holds a display equation, a code block or a
 * table and scrolls sideways instead of widening the page at 360px. It takes
 * keyboard focus so it can be scrolled without a pointer, and a group role so
 * it may carry a name. Display maths uses a span, because it can sit inside a
 * paragraph.
 */
function openScrollBox(tag: "div" | "span", label: string): string {
	return `<${tag} class="rich-text-scroll" role="group" tabindex="0" aria-label="${label}">`;
}

function scrollBox(tag: "div" | "span", label: string, content: string): string {
	return `${openScrollBox(tag, label)}${content}</${tag}>`;
}

/** Starts invalid TeX with words a screen reader speaks, so the error is not shown by colour alone. */
const invalidMathsPrefix = "<span class=\"d-sr-only\">Invalid maths: </span>";

function renderMaths(expression: string, displayMode: boolean): string {
	try {
		const html = katex.renderToString(expression, { ...katexOptions, displayMode });
		// KaTeX renders bad TeX as one span of its source with the error class.
		return html.replace(/^(<span class="katex-error"[^>]*>)/, `$1${invalidMathsPrefix}`);
	} catch {
		// With throwOnError off KaTeX reports bad TeX itself; this catches anything else it throws.
		return `<span class="katex-error">${invalidMathsPrefix}${escapeHtml(expression)}</span>`;
	}
}

/**
 * A markdown-it instance with raw HTML, images and every link scheme but the
 * allowed ones turned off, and in inline mode links of any kind. The KaTeX
 * plugin only parses the maths: its renderers are replaced so the options
 * above apply and, in inline mode, display maths renders inline.
 */
function createMarkdown(inline: boolean) {
	const markdown = new MarkdownIt({ html: false, breaks: true, linkify: false, typographer: false });
	markdown.use(markdownItKatex);
	markdown.disable("image");
	if (inline) {
		// An option is a radio's or checkbox's label, where a link would be a second control.
		markdown.disable(["link", "autolink"]);
	}
	markdown.validateLink = (url) => allowedLink.test(url.trim());

	const rules = markdown.renderer.rules;
	rules.math_inline = (tokens, index) => renderMaths(tokens[index].content, false);
	for (const rule of ["math_block", "math_inline_block", "math_inline_bare_block"]) {
		rules[rule] = (tokens, index) => {
			if (inline) {
				return renderMaths(tokens[index].content, false);
			}
			return scrollBox("span", "Equation", renderMaths(tokens[index].content, true));
		};
	}
	// A prompt sits under the page's own headings, so a heading in it stays bold text.
	rules.heading_open = () => "<p><strong>";
	rules.heading_close = () => "</strong></p>\n";
	// Fenced and indented code alike; RichText highlights only a fence that names its language.
	for (const rule of ["fence", "code_block"]) {
		const renderCode = rules[rule];
		rules[rule] = (tokens, index, options, environment, renderer) => {
			const code = renderCode?.(tokens, index, options, environment, renderer) ?? "";
			return scrollBox("div", "Code", code.trimEnd()) + "\n";
		};
	}
	rules.table_open = (tokens, index, options, _environment, renderer) => openScrollBox("div", "Table") + renderer.renderToken(tokens, index, options);
	rules.table_close = (tokens, index, options, _environment, renderer) => renderer.renderToken(tokens, index, options).trimEnd() + "</div>\n";
	return markdown;
}

const blockMarkdown = createMarkdown(false);
const inlineMarkdown = createMarkdown(true);

/** A sanitiser of this module's own, so its hook leaves any other use of DOMPurify alone. */
const purify = createDOMPurify(window);

// A second line of defence after markdown-it: a link that still names another
// scheme loses its target, and every link opens in a new tab without an opener.
purify.addHook("afterSanitizeAttributes", (node) => {
	if (node.tagName !== "A") {
		return;
	}
	if (!allowedLink.test(node.getAttribute("href") ?? "")) {
		node.removeAttribute("href");
		return;
	}
	node.setAttribute("target", "_blank");
	node.setAttribute("rel", "noopener noreferrer");
});

// DOMPurify drops KaTeX's <semantics> and <annotation> but would keep the
// annotation's TeX source as stray text in the <math>; its content goes too.
function sanitize(html: string): string {
	return purify.sanitize(html, { ADD_FORBID_CONTENTS: ["annotation"] });
}

/**
 * Renders question text to sanitised HTML.
 * @param source The Markdown the instructor typed.
 * @param options inline renders inline Markdown only, with no block elements, for a choice's option.
 * @return HTML that is safe for RichText to put in the page.
 */
export function renderMarkdown(source: string, options: { inline?: boolean } = {}): string {
	const html = options.inline ? inlineMarkdown.renderInline(source) : blockMarkdown.render(source);
	return sanitize(html);
}

/**
 * Renders one LaTeX expression, such as a student's maths answer, to
 * sanitised HTML. The whole string is maths, never Markdown.
 * @param latex The LaTeX the maths input sent.
 * @param options display renders it as display maths rather than inline.
 * @return HTML that is safe for MathsLatex to put in the page, or nothing for blank LaTeX.
 */
export function renderLatex(latex: string, options: { display?: boolean } = {}): string {
	if (latex.trim() === "") {
		return "";
	}
	return sanitize(renderMaths(latex, options.display ?? false));
}
