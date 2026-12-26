import type { HighlighterCore, LanguageInput } from "shiki/core";

// Shiki colours fenced code in ADR-005's teaching languages. Everything here
// loads on first use, in its own chunks: the core, the JavaScript regular
// expression engine (the WebAssembly one would need 'wasm-unsafe-eval' in the
// Content-Security-Policy), both themes, and each language when a block first
// needs it.

/** The plain GitHub themes miss AA contrast for comments; these meet it. */
const themes = { light: "github-light-default", dark: "github-dark-default" } as const;

/** The teaching languages, under each name an author might give a fence. */
const languageLoaders = new Map<string, () => LanguageInput>(Object.entries({
	python: () => import("shiki/langs/python.mjs"),
	javascript: () => import("shiki/langs/javascript.mjs"),
	typescript: () => import("shiki/langs/typescript.mjs"),
	java: () => import("shiki/langs/java.mjs"),
	c: () => import("shiki/langs/c.mjs"),
	cpp: () => import("shiki/langs/cpp.mjs"),
	csharp: () => import("shiki/langs/csharp.mjs"),
	sql: () => import("shiki/langs/sql.mjs"),
	html: () => import("shiki/langs/html.mjs"),
	css: () => import("shiki/langs/css.mjs"),
	json: () => import("shiki/langs/json.mjs"),
	bash: () => import("shiki/langs/bash.mjs"),
	r: () => import("shiki/langs/r.mjs"),
	matlab: () => import("shiki/langs/matlab.mjs"),
}));

const languageAliases = new Map(Object.entries({
	py: "python",
	js: "javascript",
	ts: "typescript",
	"c++": "cpp",
	"c#": "csharp",
	cs: "csharp",
	sh: "bash",
	shell: "bash",
}));

let highlighter: Promise<HighlighterCore> | undefined;
const loadedLanguages = new Map<string, Promise<void>>();

function loadHighlighter(): Promise<HighlighterCore> {
	highlighter ??= (async () => {
		const [{ createHighlighterCore }, { createJavaScriptRegexEngine }] = await Promise.all([
			import("shiki/core"),
			import("shiki/engine/javascript"),
		]);
		return createHighlighterCore({
			themes: [import("shiki/themes/github-light-default.mjs"), import("shiki/themes/github-dark-default.mjs")],
			langs: [],
			engine: createJavaScriptRegexEngine(),
		});
	})();
	const loading = highlighter;
	// A failed load is forgotten, so the next block tries again rather than failing for the page's life.
	loading.catch(() => {
		if (highlighter === loading) {
			highlighter = undefined;
		}
	});
	return loading;
}

/**
 * Loads the highlighter's core and themes ahead of time, so the first code
 * block fetches only its language. Resolves either way; a failure is
 * forgotten, so the first block tries again.
 */
export async function preloadHighlighter(): Promise<void> {
	try {
		await loadHighlighter();
	} catch {
		// The first block that needs it loads it again.
	}
}

/** Loads a language once, however many blocks ask for it at the same time, and again after a failure. */
function loadLanguage(core: HighlighterCore, language: string, loader: () => LanguageInput): Promise<void> {
	let loading = loadedLanguages.get(language);
	if (!loading) {
		const attempt = core.loadLanguage(loader());
		loadedLanguages.set(language, attempt);
		attempt.catch(() => {
			if (loadedLanguages.get(language) === attempt) {
				loadedLanguages.delete(language);
			}
		});
		loading = attempt;
	}
	return loading;
}

/** The listed language a fence's name stands for, if any. */
function listedLanguage(name: string): string | undefined {
	const key = name.trim().toLowerCase();
	const language = languageAliases.get(key) ?? key;
	return languageLoaders.has(language) ? language : undefined;
}

/**
 * Highlights code in a listed language.
 * @param code The code, as plain text.
 * @param language The name given after the opening fence.
 * @return Shiki's HTML, a pre.shiki with light and dark colours, or null when the language is not listed.
 */
export async function highlightCode(code: string, language: string): Promise<string | null> {
	const listed = listedLanguage(language);
	const loader = listed ? languageLoaders.get(listed) : undefined;
	if (!listed || !loader) {
		return null;
	}
	const core = await loadHighlighter();
	await loadLanguage(core, listed, loader);
	return core.codeToHtml(code, { lang: listed, themes });
}
