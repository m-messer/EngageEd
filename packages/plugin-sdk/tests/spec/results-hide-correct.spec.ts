import { satisfies } from "semver";
import { describe, expect, it } from "vitest";
import { defineComponent } from "vue";
import { PluginRegistryError } from "../../src/errors.js";
import { PLUGIN_API_VERSION } from "../../src/manifest.js";
import { createQuestionRegistry } from "../../src/registry.js";
import { SHORT_TYPE, shortManifest, shortPlugin } from "../../src/testing.js";
import { createWebRegistry, type WebQuestionPlugin } from "../../src/web.js";

/*
 * F19 "presenter view", plugins slice: plugin contract 1.2.0 adds, on a
 * plugin's web part, an optional `resultsHideCorrect` flag. By it a plugin
 * declares that its results component honours `showCorrect: false` and
 * `groupLimit`, so the projector may draw its results before the answer is
 * revealed (ADR-017, "Correctness waits for the instructor").
 *
 * The flag is new in a minor version, so a plugin written for ^1.0.0 still
 * installs. When it is given it must be true: the registry's checks refuse
 * any other value, naming the plugin and the flag.
 *
 * The flag is not in the WebPart type until the implementation adds it, so
 * the fixtures here are built through a cast.
 */

const renders = defineComponent({ name: "RendersNothing", setup: () => () => null });

/** The short answer fixture as the browser sees it, requiring `requires`, with `resultsHideCorrect` set to `value` unless it is left out. */
function webPluginWith(flag: { value: unknown } | undefined, requires = "^1.0.0"): WebQuestionPlugin {
	const web: Record<string, unknown> = {
		label: "Short answer",
		noun: "short-answer question",
		emptyDraft: () => ({ answer: "" }),
		toDraft: () => ({ answer: "" }),
		toContent: (draft: unknown) => draft,
		loadStudentComponents: async () => ({ answer: renders, feedback: renders }),
		loadInstructorComponents: async () => ({ summary: renders, editor: renders, results: renders }),
	};
	if (flag !== undefined) {
		web.resultsHideCorrect = flag.value;
	}
	return {
		manifest: { ...shortManifest, requires },
		type: shortPlugin.type,
		shared: shortPlugin.shared,
		web,
	} as unknown as WebQuestionPlugin;
}

/** The flag as the registry's plugin for a type has it. */
function flagOf(plugin: WebQuestionPlugin | undefined): unknown {
	return (plugin?.web as { resultsHideCorrect?: unknown } | undefined)?.resultsHideCorrect;
}

/** Builds a registry that must be refused and gives the error it was refused with. */
function refusal(build: () => unknown): PluginRegistryError {
	let thrown: unknown;
	try {
		build();
	} catch (error) {
		thrown = error;
	}
	expect(thrown, "the registry refused the plugin").toBeInstanceOf(PluginRegistryError);
	return thrown as PluginRegistryError;
}

describe("PLUGIN_API_VERSION (F19)", () => {
	it("is 1.2.0: the contract gained the optional resultsHideCorrect flag and the results component's showCorrect and groupLimit", () => {
		expect(PLUGIN_API_VERSION).toBe("1.2.0");
	});

	it("still satisfies a plugin written for ^1.0.0, as a minor version breaks none", () => {
		expect(satisfies(PLUGIN_API_VERSION, "^1.0.0")).toBe(true);
		expect(() => createWebRegistry([webPluginWith(undefined, "^1.0.0")])).not.toThrow();
	});

	it("installs a plugin that requires ^1.2.0, the first contract with the flag", () => {
		expect(() => createWebRegistry([webPluginWith({ value: true }, "^1.2.0")])).not.toThrow();
	});
});

describe("the resultsHideCorrect flag: a web part the registry accepts (F19)", () => {
	it("accepts a web part that sets it to true, and keeps it on the plugin the registry finds by its type", () => {
		const registry = createWebRegistry([webPluginWith({ value: true })]);

		expect(flagOf(registry.plugin(SHORT_TYPE))).toBe(true);
	});

	it("accepts a web part that leaves it out, which the projector then shows its fallback sentence for", () => {
		const registry = createWebRegistry([webPluginWith(undefined)]);

		expect(flagOf(registry.plugin(SHORT_TYPE))).toBeUndefined();
	});

	it("lets one plugin set it beside another that does not, each keeping its own", () => {
		const other = {
			...webPluginWith(undefined),
			manifest: { ...shortManifest, id: "org.example.other" },
			type: "org.example.other",
		} as unknown as WebQuestionPlugin;

		const registry = createWebRegistry([other, webPluginWith({ value: true })]);

		expect(flagOf(registry.plugin(SHORT_TYPE))).toBe(true);
		expect(flagOf(registry.plugin("org.example.other"))).toBeUndefined();
	});
});

describe("the resultsHideCorrect flag: a value the registry refuses (F19)", () => {
	it.each([
		["false", false],
		["the text true", "true"],
		["the number 1", 1],
		["null", null],
		["an object", {}],
		["a function", () => true],
	])("refuses it set to %s, naming the plugin and the flag", (_label, value) => {
		const error = refusal(() => createWebRegistry([webPluginWith({ value })]));

		expect(error.pluginId).toBe(SHORT_TYPE);
		expect(error.message).toContain(SHORT_TYPE);
		expect(error.message).toContain("resultsHideCorrect");
	});

	it("refuses it through the shared registry's checks too, which every registry runs", () => {
		const error = refusal(() => createQuestionRegistry([webPluginWith({ value: false })]));

		expect(error.pluginId).toBe(SHORT_TYPE);
		expect(error.message).toContain("resultsHideCorrect");
	});

	it("names the faulty plugin, not a valid one before it", () => {
		const valid = {
			...webPluginWith({ value: true }),
			manifest: { ...shortManifest, id: "org.example.valid" },
			type: "org.example.valid",
		} as unknown as WebQuestionPlugin;

		const error = refusal(() => createWebRegistry([valid, webPluginWith({ value: 0 })]));

		expect(error.pluginId).toBe(SHORT_TYPE);
		expect(error.message).toContain("resultsHideCorrect");
	});
});
