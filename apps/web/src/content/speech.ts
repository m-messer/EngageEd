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

/**
 * Loads and sets up the engine once, however many formulas ask at the same
 * time. On import the engine starts setting itself up and asks for its rule
 * files after a 10 ms timer; the setup here runs straight after the import,
 * before that timer, so the custom loader is in place when it asks.
 */
function loadEngine(): Promise<SpeechRuleEngine> {
	engine ??= (async () => {
		const speechRuleEngine = await import("speech-rule-engine/mjs/index.js");
		const features = { locale: "en", domain: "clearspeak", style: "default", custom: loadRules };
		// The engine's declared feature type leaves out the custom loader, which it accepts.
		await speechRuleEngine.setupEngine(features as unknown as Record<string, string>);
		await speechRuleEngine.engineReady();
		if (rulesFailed) {
			throw new Error("Speech rules failed to load");
		}
		return speechRuleEngine;
	})();
	return engine;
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
