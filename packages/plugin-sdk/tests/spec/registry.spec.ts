import { describe, expect, it } from "vitest";
import { createQuestionRegistry, type QuestionPlugin } from "../../src/index.js";
import { SHORT_CHECKED_TYPE, SHORT_TYPE, shortCheckedPlugin, shortManifest, shortPlugin } from "../../src/testing.js";

/** A plugin with a bundled plugin's id, built from the short answer fixture. */
const mcqPlugin: QuestionPlugin = {
	...shortPlugin,
	manifest: { ...shortManifest, id: "io.github.m-messer.engageed.mcq", name: "Multiple choice" },
	type: "io.github.m-messer.engageed.mcq",
};

describe("createQuestionRegistry: the installed plugins (R1)", () => {
	it("keeps the plugins in the order it was given them", () => {
		const registry = createQuestionRegistry([shortCheckedPlugin, mcqPlugin, shortPlugin]);

		expect(registry.plugins).toEqual([shortCheckedPlugin, mcqPlugin, shortPlugin]);
	});

	it("finds each plugin by its type", () => {
		const registry = createQuestionRegistry([mcqPlugin, shortPlugin, shortCheckedPlugin]);

		expect(registry.plugin("io.github.m-messer.engageed.mcq")).toBe(mcqPlugin);
		expect(registry.plugin(SHORT_TYPE)).toBe(shortPlugin);
		expect(registry.plugin(SHORT_CHECKED_TYPE)).toBe(shortCheckedPlugin);
	});

	it("gives undefined for a type no plugin has, including a short name and a prototype key", () => {
		const registry = createQuestionRegistry([mcqPlugin, shortPlugin]);

		expect(registry.plugin("hologram")).toBeUndefined();
		expect(registry.plugin("mcq")).toBeUndefined();
		expect(registry.plugin("")).toBeUndefined();
		expect(registry.plugin("constructor")).toBeUndefined();
		expect(registry.plugin("toString")).toBeUndefined();
	});

	it("builds an empty registry from no plugins", () => {
		const registry = createQuestionRegistry([]);

		expect(registry.plugins).toEqual([]);
		expect(registry.plugin(SHORT_TYPE)).toBeUndefined();
	});

	it("freezes the registry and its plugins array", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		expect(Object.isFrozen(registry)).toBe(true);
		expect(Object.isFrozen(registry.plugins)).toBe(true);
	});

	it("is a snapshot: changing the list it was built from changes nothing in it", () => {
		const list: QuestionPlugin[] = [shortPlugin];
		const registry = createQuestionRegistry(list);

		list.push(mcqPlugin);
		list[0] = shortCheckedPlugin;

		expect(registry.plugins).toEqual([shortPlugin]);
		expect(registry.plugin("io.github.m-messer.engageed.mcq")).toBeUndefined();
		expect(registry.plugin(SHORT_TYPE)).toBe(shortPlugin);
	});
});

describe("createQuestionRegistry: checked types (R6)", () => {
	it("is true for a plugin with a checker part", () => {
		const registry = createQuestionRegistry([shortPlugin, shortCheckedPlugin]);

		expect(registry.isChecked(SHORT_CHECKED_TYPE)).toBe(true);
	});

	it("is false for a plugin without a checker part", () => {
		const registry = createQuestionRegistry([shortPlugin, shortCheckedPlugin]);

		expect(registry.isChecked(SHORT_TYPE)).toBe(false);
	});

	it("is false for a type no plugin has", () => {
		const registry = createQuestionRegistry([shortPlugin, shortCheckedPlugin]);

		expect(registry.isChecked("hologram")).toBe(false);
		expect(registry.isChecked("constructor")).toBe(false);
	});
});
