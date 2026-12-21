import { preloadStudentKitComponents } from "@/components/kitComponents";
import { loadMathsLatex } from "@/components/LazyMathsLatex";
import { loadRichText } from "@/components/LazyRichText";
import { preloadHighlighter } from "./highlighter";
import { loadMathLive } from "./mathlive";

// The host kit's own code that a type's student components use, which loads
// on first use: its student components, RichText (with KaTeX and
// markdown-it), MathsLatex, and what those load themselves, MathLive and the
// Shiki highlighter. A student's page loads it on joining, with every type's
// student components, so nothing is fetched while a question opens
// (ADR-015). The kit components only an instructor's views use are left to
// load on first use. Each loader is memoised, so this never loads anything
// twice.

/**
 * Loads the host kit's student components, resolving once they have settled, and
 * starts loading MathLive and the highlighter without waiting for them.
 * Never rejects: a chunk that failed loads again when first used.
 */
export async function preloadHostKit(): Promise<void> {
	loadMathLive().catch(() => {
		// The maths input loads it again, and says so if it cannot.
	});
	void preloadHighlighter();
	await Promise.allSettled([preloadStudentKitComponents(), loadRichText(), loadMathsLatex()]);
}
