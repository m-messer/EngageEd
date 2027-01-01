import { createQuestionRegistry } from "@engageed/plugin-sdk";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import { describe, expect, it } from "vitest";
import * as list from "../../src/index.js";

/*
 * F14, slice first-party (F2): @engageed/plugins is the one configured
 * list of installed question types. PLUGINS holds the server plugins, in the
 * order instructors are offered the types in: mcq, mathsExpression, stack,
 * shortAnswer and, from F18, the Q&A slot.
 *
 * PLUGINS is looked up at run time so that before it exists each test fails
 * on what it checks instead of the whole file failing to load.
 */

function plugins(): readonly ServerQuestionPlugin[] {
	const found = (list as unknown as Record<string, unknown>).PLUGINS;
	if (!Array.isArray(found)) {
		throw new Error("@engageed/plugins exports no PLUGINS array yet");
	}
	return found as ServerQuestionPlugin[];
}

describe("PLUGINS (F2)", () => {
	it("lists the types in the order multiple choice, maths expression, STACK, short answer, Q&A", () => {
		expect(plugins().map((plugin) => plugin.type)).toEqual(["io.github.m-messer.engageed.mcq", "io.github.m-messer.engageed.maths-expression", "io.github.m-messer.engageed.stack", "io.github.m-messer.engageed.short-answer", "io.github.m-messer.engageed.qa"]);
	});

	it("gives each plugin its id as its type", () => {
		const ids = plugins().map((plugin) => plugin.manifest.id);

		expect(ids).toEqual(plugins().map((plugin) => plugin.type));
	});

	it("lists server plugins: each has its server part", () => {
		for (const plugin of plugins()) {
			expect(typeof plugin.server.toStoredContent).toBe("function");
			expect(typeof plugin.server.toStudentContent).toBe("function");
			expect(typeof plugin.server.validateAnswer).toBe("function");
		}
	});

	it("gives a checker part to the maths expression and STACK plugins only", () => {
		const checkedTypes = plugins()
			.filter((plugin) => plugin.checked !== undefined)
			.map((plugin) => plugin.type);

		expect(checkedTypes).toEqual(["io.github.m-messer.engageed.maths-expression", "io.github.m-messer.engageed.stack"]);
	});
});

describe("createQuestionRegistry(PLUGINS) (F2)", () => {
	it("succeeds, keeping the plugins in order", () => {
		const registry = createQuestionRegistry(plugins());

		expect(registry.plugins.map((plugin) => plugin.type)).toEqual(["io.github.m-messer.engageed.mcq", "io.github.m-messer.engageed.maths-expression", "io.github.m-messer.engageed.stack", "io.github.m-messer.engageed.short-answer", "io.github.m-messer.engageed.qa"]);
	});

	it("finds each plugin by its type and no other type", () => {
		const registry = createQuestionRegistry(plugins());

		expect(registry.plugin("io.github.m-messer.engageed.mcq")?.manifest.id).toBe("io.github.m-messer.engageed.mcq");
		expect(registry.plugin("io.github.m-messer.engageed.maths-expression")?.manifest.id).toBe("io.github.m-messer.engageed.maths-expression");
		expect(registry.plugin("io.github.m-messer.engageed.stack")?.manifest.id).toBe("io.github.m-messer.engageed.stack");
		expect(registry.plugin("io.github.m-messer.engageed.short-answer")?.manifest.id).toBe("io.github.m-messer.engageed.short-answer");
		expect(registry.plugin("hologram")).toBeUndefined();
	});

	it("knows which types are checked", () => {
		const registry = createQuestionRegistry(plugins());

		expect(registry.isChecked("io.github.m-messer.engageed.mcq")).toBe(false);
		expect(registry.isChecked("io.github.m-messer.engageed.maths-expression")).toBe(true);
		expect(registry.isChecked("io.github.m-messer.engageed.stack")).toBe(true);
		expect(registry.isChecked("io.github.m-messer.engageed.short-answer")).toBe(false);
		expect(registry.isChecked("io.github.m-messer.engageed.qa")).toBe(false);
	});
});

describe("the Q&A slot in PLUGINS (F18)", () => {
	const QA_TYPE = "io.github.m-messer.engageed.qa";
	const flagOf = (plugin: ServerQuestionPlugin | undefined): unknown =>
		(plugin?.shared as { audienceQuestions?: unknown } | undefined)?.audienceQuestions;

	it("is found by its type, named Q&A", () => {
		const registry = createQuestionRegistry(plugins());

		expect(registry.plugin(QA_TYPE)?.manifest.id).toBe(QA_TYPE);
		expect(registry.plugin(QA_TYPE)?.manifest.name).toBe("Q&A");
	});

	it("is the only bundled plugin that collects audience questions", () => {
		const collecting = plugins()
			.filter((plugin) => flagOf(plugin) === true)
			.map((plugin) => plugin.type);

		expect(collecting).toEqual([QA_TYPE]);
		for (const plugin of plugins().filter((listed) => listed.type !== QA_TYPE)) {
			expect(flagOf(plugin), plugin.type).toBeUndefined();
		}
	});
});
