import { renderLatex } from "../src/content/renderMarkdown";

// Which formulas are on the page (F12). KaTeX's <annotation> holding the
// LaTeX is sanitised away (ADR-005), so a formula is told by the text of its
// MathML, compared with what the app's own renderer makes of the LaTeX
// expected there.

/** The text of the MathML of each formula KaTeX rendered inside `root`, in page order. */
export function renderedMaths(root: ParentNode = document): string[] {
	return [...root.querySelectorAll(".katex .katex-mathml math")].map((math) => math.textContent ?? "");
}

/** The text of the MathML the app renders for each of these LaTeX strings, to compare with `renderedMaths`. */
export function mathsOf(...latex: string[]): string[] {
	return latex.map((source) => {
		const holder = document.createElement("div");
		holder.innerHTML = renderLatex(source);
		const text = holder.querySelector(".katex .katex-mathml math")?.textContent;
		if (!text) {
			throw new Error(`renderLatex made no MathML of ${source}`);
		}
		return text;
	});
}
