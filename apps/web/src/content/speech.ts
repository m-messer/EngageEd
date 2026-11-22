// Speech Rule Engine speaks the MathML that KaTeX renders, so RichText can
// give each formula an English name (ADR-005). It loads on first use, in its
// own chunk, with its English rule files bundled beside it: they reach it
// through its custom loader, never from its default CDN.

type SpeechRuleEngine = typeof import("speech-rule-engine/mjs/index.js");

/** The rule files English speech needs, each loaded as text the first time Speech Rule Engine asks for it. */
const localeLoaders = new Map<string, () => Promise<{ default: string }>>(Object.entries({
	base: () => import("speech-rule-engine/lib/mathmaps/base.json?raw"),
	en: () => import("speech-rule-engine/lib/mathmaps/en.json?raw"),
}));

let engine: Promise<SpeechRuleEngine> | undefined;

/** Set when a rule file fails to load. The engine only logs that and goes on, speaking badly. */
let rulesFailed = false;

/** The engine's custom loader: a rule file's JSON, as text. */
async function loadRules(locale: string): Promise<string> {
	try {
		const loader = localeLoaders.get(locale);
		if (!loader) {
			throw new Error(`No bundled speech rules for ${locale}`);
		}
		return (await loader()).default;
	} catch (error) {
		rulesFailed = true;
		throw error;
	}
}

declare global {
	/** Settings Speech Rule Engine merges into every setup, including the one it starts on import. */
	// eslint-disable-next-line no-var
	var SREfeature: Record<string, unknown> | undefined;
}

/**
 * Loads and sets up the engine once, however many formulas ask at the same
 * time. Importing the engine starts a setup that asks for its rule files
 * before any code after the import can run, so the settings, custom loader
 * included, go in the global it reads first.
 */
function loadEngine(): Promise<SpeechRuleEngine> {
	engine ??= (async () => {
		globalThis.SREfeature = { locale: "en", domain: "clearspeak", style: "default", custom: loadRules };
		const speechRuleEngine = await import("speech-rule-engine/mjs/index.js");
		await speechRuleEngine.engineReady();
		if (rulesFailed) {
			throw new Error("Speech rules failed to load");
		}
		return speechRuleEngine;
	})();
	const loading = engine;
	// A failed load is forgotten, so a later formula tries again. A rule file
	// that failed stays failed: the engine never asks for it twice.
	loading.catch(() => {
		if (engine === loading) {
			engine = undefined;
		}
	});
	return loading;
}

/**
 * Whether markup is a well-formed MathML math element. The engine's own
 * parser does not refuse anything else: it speaks the parser's error message.
 */
function isMathml(mathml: string): boolean {
	try {
		const parsed = new DOMParser().parseFromString(mathml, "application/xml");
		return parsed.documentElement?.localName === "math" && parsed.getElementsByTagName("parsererror").length === 0;
	} catch {
		return false;
	}
}

/**
 * Speaks a formula.
 * @param mathml A MathML math element, as markup.
 * @return Its spoken English, or null when the engine could not load or speak it.
 */
export async function speakMathml(mathml: string): Promise<string | null> {
	if (!isMathml(mathml)) {
		return null;
	}
	try {
		const speechRuleEngine = await loadEngine();
		return speechRuleEngine.toSpeech(mathml) || null;
	} catch {
		return null;
	}
}
