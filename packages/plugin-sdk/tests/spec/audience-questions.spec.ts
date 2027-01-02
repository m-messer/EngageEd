import { describe, expect, it } from "vitest";
import { satisfies } from "semver";
import { createQuestionRegistry, PLUGIN_API_VERSION, PluginRegistryError, type QuestionPlugin } from "../../src/index.js";
import { createServerRegistry, type ServerQuestionPlugin } from "../../src/server.js";
import { SHORT_TYPE, shortManifest, shortPlugin } from "../../src/testing.js";

/*
 * F18 "Q&A", api-slot slice: the plugin contract gains one optional flag on
 * the shared part, `audienceQuestions`. A question of a type whose plugin
 * sets it is a Q&A slot: while it is on screen and open, students ask the
 * instructor questions instead of answering it. Core never names that type;
 * it asks the registry for the plugin and reads the flag, so a third-party
 * plugin may set it too.
 *
 * The flag is new in contract version 1.1.0, a minor version, so a plugin
 * written for 1.0.0 still installs. The registry's checks refuse the flag,
 * naming the plugin, when it is there but anything other than true.
 *
 * The flag is not in the SharedPart type until the implementation adds it,
 * so the fixtures here are built through a cast.
 */

/**
 * The fake third-party plugin with `audienceQuestions` set to `value` on its
 * shared part. It requires ^1.1.0, the first contract with the flag, unless
 * told otherwise: the refusals below require ^1.0.0, which this core
 * satisfies before and after the change, so that only the flag can be what
 * is refused.
 */
function withFlag(value: unknown, requires = "^1.1.0"): ServerQuestionPlugin {
	return {
		...shortPlugin,
		manifest: { ...shortManifest, requires },
		shared: { ...shortPlugin.shared, audienceQuestions: value },
	} as unknown as ServerQuestionPlugin;
}

/** The flag as the registry's plugin for a type has it. */
function flagOf(plugin: QuestionPlugin | undefined): unknown {
	return (plugin?.shared as { audienceQuestions?: unknown } | undefined)?.audienceQuestions;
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

describe("PLUGIN_API_VERSION (F18)", () => {
	it("is 1.2.0, a later minor version than 1.1.0, which gained the optional audienceQuestions flag", () => {
		expect(PLUGIN_API_VERSION).toBe("1.2.0");
		expect(satisfies(PLUGIN_API_VERSION, "^1.1.0")).toBe(true);
	});

	it("still satisfies a plugin written for ^1.0.0, as a minor version breaks none", () => {
		expect(satisfies(PLUGIN_API_VERSION, "^1.0.0")).toBe(true);
		expect(() => createQuestionRegistry([{ ...shortPlugin, manifest: { ...shortManifest, requires: "^1.0.0" } }])).not.toThrow();
	});

	it("installs a plugin that requires ^1.1.0", () => {
		expect(() => createQuestionRegistry([{ ...shortPlugin, manifest: { ...shortManifest, requires: "^1.1.0" } }])).not.toThrow();
	});
});

describe("the audienceQuestions flag: a plugin the registry accepts (F18)", () => {
	it("accepts a plugin that sets it to true, and keeps it on the plugin the registry finds by its type", () => {
		const registry = createQuestionRegistry([withFlag(true)]);

		expect(flagOf(registry.plugin(SHORT_TYPE))).toBe(true);
	});

	it("accepts a plugin that leaves it out, which then collects answers as before", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		expect(flagOf(registry.plugin(SHORT_TYPE))).toBeUndefined();
	});

	it("accepts it through the server registry too", () => {
		const server = createServerRegistry([withFlag(true)]);

		expect(flagOf(server.plugin(SHORT_TYPE))).toBe(true);
	});

	it("lets one plugin set it beside others that do not, each keeping its own", () => {
		const other: QuestionPlugin = {
			...shortPlugin,
			manifest: { ...shortManifest, id: "org.example.other" },
			type: "org.example.other",
		};

		const registry = createQuestionRegistry([other, withFlag(true)]);

		expect(flagOf(registry.plugin(SHORT_TYPE))).toBe(true);
		expect(flagOf(registry.plugin("org.example.other"))).toBeUndefined();
	});
});

describe("the audienceQuestions flag: a value the registry refuses (F18)", () => {
	it.each([
		["false", false],
		["the text true", "true"],
		["the number 1", 1],
		["null", null],
		["an object", {}],
		["a function", () => true],
	])("refuses it set to %s, naming the plugin and the flag", (_label, value) => {
		const error = refusal(() => createQuestionRegistry([withFlag(value, "^1.0.0")]));

		expect(error.message).toContain(SHORT_TYPE);
		expect(error.message).toContain("audienceQuestions");
		expect(error.pluginId).toBe(SHORT_TYPE);
	});

	it("refuses it through the server registry, naming the plugin and the flag", () => {
		const error = refusal(() => createServerRegistry([withFlag(false, "^1.0.0")]));

		expect(error.pluginId).toBe(SHORT_TYPE);
		expect(error.message).toContain("audienceQuestions");
	});

	it("names the faulty plugin, not a valid one before it", () => {
		const valid: QuestionPlugin = {
			...shortPlugin,
			manifest: { ...shortManifest, id: "org.example.valid" },
			type: "org.example.valid",
		};

		const error = refusal(() => createQuestionRegistry([valid, withFlag(0, "^1.0.0")]));

		expect(error.pluginId).toBe(SHORT_TYPE);
		expect(error.message).toContain("audienceQuestions");
	});
});
