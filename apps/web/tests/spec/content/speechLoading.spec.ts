import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// How speakMathml loads Speech Rule Engine, with a stand-in for the engine so
// each test starts from a fresh, unloaded module.

const fraction = "<math><mfrac><mn>1</mn><mn>2</mn></mfrac></math>";

type Feature = Record<string, unknown>;

/**
 * A stand-in engine. Like the real one, setting it up asks the custom loader
 * for the base rules and then the locale's, and logs rather than throws when
 * the loader fails.
 */
function fakeEngine() {
	const features: Feature[] = [];
	const loaded: string[] = [];
	return {
		features,
		loaded,
		module: {
			setupEngine: vi.fn(async (feature: Feature) => {
				features.push(feature);
				const loader = feature.custom as ((locale: string) => Promise<string>) | undefined;
				for (const locale of ["base", String(feature.locale)]) {
					await loader?.(locale).then((rules) => {
						loaded.push(`${locale}:${rules.length > 0}`);
					}, () => {
						loaded.push(`${locale}:failed`);
					});
				}
				return "";
			}),
			engineReady: vi.fn(async () => []),
			toSpeech: vi.fn(() => "one half"),
		},
	};
}

async function importSpeech() {
	return (await import("@/content/speech")).speakMathml;
}

beforeEach(() => {
	vi.resetModules();
});

afterEach(() => {
	vi.doUnmock("speech-rule-engine/mjs/index.js");
	vi.doUnmock("speech-rule-engine/lib/mathmaps/en.json?raw");
});

describe("loading Speech Rule Engine", () => {
	it("sets it up once, in English with ClearSpeak, however many formulas ask at the same time", async () => {
		const engine = fakeEngine();
		vi.doMock("speech-rule-engine/mjs/index.js", () => engine.module);
		const speakMathml = await importSpeech();

		const speeches = await Promise.all([speakMathml(fraction), speakMathml(fraction), speakMathml(fraction)]);

		expect(speeches).toEqual(["one half", "one half", "one half"]);
		expect(engine.module.setupEngine).toHaveBeenCalledTimes(1);
		expect(engine.features[0]).toMatchObject({ locale: "en", domain: "clearspeak" });
		expect(engine.features[0].custom, "a custom loader for the rule files").toBeTypeOf("function");
		expect(engine.loaded).toEqual(["base:true", "en:true"]);
	});

	it("returns null when the engine cannot be loaded", async () => {
		vi.doMock("speech-rule-engine/mjs/index.js", () => {
			throw new Error("chunk failed to load");
		});
		const speakMathml = await importSpeech();

		expect(await speakMathml(fraction)).toBeNull();
	});

	it("returns null when the English rules cannot be loaded", async () => {
		const engine = fakeEngine();
		vi.doMock("speech-rule-engine/mjs/index.js", () => engine.module);
		vi.doMock("speech-rule-engine/lib/mathmaps/en.json?raw", () => {
			throw new Error("chunk failed to load");
		});
		const speakMathml = await importSpeech();

		expect(await speakMathml(fraction)).toBeNull();
		expect(engine.loaded).toContain("en:failed");
	});

	it("returns null when the engine throws on a formula", async () => {
		const engine = fakeEngine();
		engine.module.toSpeech.mockImplementation(() => {
			throw new Error("Processing error");
		});
		vi.doMock("speech-rule-engine/mjs/index.js", () => engine.module);
		const speakMathml = await importSpeech();

		expect(await speakMathml(fraction)).toBeNull();
	});

	it("does not load the engine for markup that is not MathML", async () => {
		const engine = fakeEngine();
		vi.doMock("speech-rule-engine/mjs/index.js", () => engine.module);
		const speakMathml = await importSpeech();

		expect(await speakMathml("<div>x</div>")).toBeNull();
		expect(engine.module.setupEngine).not.toHaveBeenCalled();
	});
});
