import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// How speakMathml loads Speech Rule Engine, with a stand-in for the engine so
// each test starts from a fresh, unloaded module.

const fraction = "<math><mfrac><mn>1</mn><mn>2</mn></mfrac></math>";

type Feature = Record<string, unknown>;

declare global {
	// eslint-disable-next-line no-var
	var SREfeature: Feature | undefined;
}

/**
 * A stand-in engine that behaves like the real one where it matters. Its
 * module sets the engine up as soon as it is evaluated, and every setup
 * merges in the global SREfeature. The first setup that finds a locale
 * unloaded loads the base rules and then the locale's, through the custom
 * loader if one is set and from its CDN otherwise, and logs rather than
 * throws when the loader fails.
 */
function fakeEngine() {
	const features: Feature[] = [];
	const loaded: string[] = [];
	let loading: Promise<void> | undefined;

	async function load(feature: Feature) {
		const loader = feature.custom as ((locale: string) => Promise<string>) | undefined;
		for (const locale of ["base", String(feature.locale ?? "en")]) {
			if (!loader) {
				loaded.push(`${locale}:cdn`);
				continue;
			}
			await loader(locale).then((rules) => {
				loaded.push(`${locale}:${rules.length > 0}`);
			}, () => {
				loaded.push(`${locale}:failed`);
			});
		}
	}

	const setupEngine = vi.fn(async (feature: Feature) => {
		const merged = { ...feature, ...globalThis.SREfeature };
		features.push(merged);
		loading ??= load(merged);
		await loading;
		return "";
	});

	return {
		features,
		loaded,
		/** The module, as importing it evaluates it: it starts its own setup straight away. */
		evaluate() {
			void setupEngine({ mode: "http" });
			return {
				setupEngine,
				engineReady: vi.fn(async () => {
					await setupEngine({});
					return [];
				}),
				toSpeech: vi.fn((): string => "one half"),
			};
		},
	};
}

async function importSpeech() {
	return (await import("@/content/speech")).speakMathml;
}

beforeEach(() => {
	vi.resetModules();
	globalThis.SREfeature = undefined;
});

afterEach(() => {
	vi.doUnmock("speech-rule-engine/mjs/index.js");
	vi.doUnmock("speech-rule-engine/lib/mathmaps/en.json?raw");
	globalThis.SREfeature = undefined;
});

describe("loading Speech Rule Engine", () => {
	it("has the bundled rules in place before the engine's own setup on import, so it never asks its CDN", async () => {
		const engine = fakeEngine();
		vi.doMock("speech-rule-engine/mjs/index.js", () => engine.evaluate());
		const speakMathml = await importSpeech();

		await speakMathml(fraction);

		expect(engine.loaded).toEqual(["base:true", "en:true"]);
	});

	it("sets it up once, in English with ClearSpeak, however many formulas ask at the same time", async () => {
		const engine = fakeEngine();
		const evaluate = vi.fn(() => engine.evaluate());
		vi.doMock("speech-rule-engine/mjs/index.js", evaluate);
		const speakMathml = await importSpeech();

		const speeches = await Promise.all([speakMathml(fraction), speakMathml(fraction), speakMathml(fraction)]);

		expect(speeches).toEqual(["one half", "one half", "one half"]);
		expect(evaluate).toHaveBeenCalledTimes(1);
		expect(engine.loaded).toEqual(["base:true", "en:true"]);
		for (const feature of engine.features) {
			expect(feature).toMatchObject({ locale: "en", domain: "clearspeak" });
		}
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
		vi.doMock("speech-rule-engine/mjs/index.js", () => engine.evaluate());
		vi.doMock("speech-rule-engine/lib/mathmaps/en.json?raw", () => {
			throw new Error("chunk failed to load");
		});
		const speakMathml = await importSpeech();

		expect(await speakMathml(fraction)).toBeNull();
		expect(engine.loaded).toContain("en:failed");
	});

	it("returns null when the engine throws on a formula", async () => {
		const engine = fakeEngine();
		vi.doMock("speech-rule-engine/mjs/index.js", () => {
			const module = engine.evaluate();
			module.toSpeech.mockImplementation(() => {
				throw new Error("Processing error");
			});
			return module;
		});
		const speakMathml = await importSpeech();

		expect(await speakMathml(fraction)).toBeNull();
	});

	it("does not load the engine for markup that is not MathML", async () => {
		const engine = fakeEngine();
		const evaluate = vi.fn(() => engine.evaluate());
		vi.doMock("speech-rule-engine/mjs/index.js", evaluate);
		const speakMathml = await importSpeech();

		expect(await speakMathml("<div>x</div>")).toBeNull();
		expect(evaluate).not.toHaveBeenCalled();
	});
});
