import { createQuestionRegistry, FIRST_PARTY_TYPES } from "@engageed/plugin-sdk";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import { describe, expect, it } from "vitest";
import * as list from "../../src/index.js";

/*
 * F14, slice first-party (F2): @engageed/plugins is the one configured
 * list of installed question types. PLUGINS holds the server plugins, in the
 * order instructors are offered the types in: mcq, mathsExpression, stack.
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
	it("lists the first-party types in the order mcq, mathsExpression, stack", () => {
		expect(plugins().map((plugin) => plugin.type)).toEqual(["mcq", "mathsExpression", "stack"]);
	});

	it("lists the first-party plugins by their ids", () => {
		const ids = plugins().map((plugin) => plugin.manifest.id);

		expect(ids).toEqual(Object.keys(FIRST_PARTY_TYPES));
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

		expect(checkedTypes).toEqual(["mathsExpression", "stack"]);
	});
});

describe("createQuestionRegistry(PLUGINS) (F2)", () => {
	it("succeeds, keeping the plugins in order", () => {
		const registry = createQuestionRegistry(plugins());

		expect(registry.plugins.map((plugin) => plugin.type)).toEqual(["mcq", "mathsExpression", "stack"]);
	});

	it("finds each plugin by its type and no other type", () => {
		const registry = createQuestionRegistry(plugins());

		expect(registry.plugin("mcq")?.manifest.id).toBe("io.github.m-messer.engageed.mcq");
		expect(registry.plugin("mathsExpression")?.manifest.id).toBe("io.github.m-messer.engageed.maths-expression");
		expect(registry.plugin("stack")?.manifest.id).toBe("io.github.m-messer.engageed.stack");
		expect(registry.plugin("hologram")).toBeUndefined();
	});

	it("knows which types are checked", () => {
		const registry = createQuestionRegistry(plugins());

		expect(registry.isChecked("mcq")).toBe(false);
		expect(registry.isChecked("mathsExpression")).toBe(true);
		expect(registry.isChecked("stack")).toBe(true);
	});
});
