// @vitest-environment node
import { PluginRegistryError } from "@engageed/plugin-sdk";
import { describe, expect, test, vi } from "vitest";

// A bundled plugin with no web part is refused when its part loads, naming
// the plugin, and left out of the registry instead of failing the first view
// of one of its questions (the page no longer checks every part at boot, F18a).
// The bundled list is replaced here by one whose STACK entry is its plugin
// without the web part. It runs in Node, where vitest.setup.ts leaves the
// registry alone, as its import fails.

vi.mock("@engageed/plugins/web", async () => {
	const { defineBundledWebPlugin } = await import("@engageed/plugin-sdk/web");
	const { mcqWebPlugin } = await import("@engageed/plugin-mcq/web");
	const { mathsExpressionWebPlugin } = await import("@engageed/plugin-maths-expression/web");
	const { stackPlugin } = await import("@engageed/plugin-stack");
	const entry = (plugin: { type: string, web: { label: string } }) => defineBundledWebPlugin({ type: plugin.type, label: plugin.web.label }, async () => plugin as never);
	return { WEB_PLUGINS: [entry(mcqWebPlugin), entry(mathsExpressionWebPlugin), defineBundledWebPlugin({ type: stackPlugin.type, label: "STACK" }, async () => ({ ...stackPlugin }) as never)] };
});

describe("the web registry", () => {
	test("refuses a bundled plugin with no web part, naming it", async () => {
		const { stackPlugin } = await import("@engageed/plugin-stack");
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const registry = await import("../../../src/question-types");

		await registry.loadQuestionTypes([stackPlugin.type]);

		expect(registry.questionType(stackPlugin.type)).toBeUndefined();
		expect(registry.questionTypeFailed(stackPlugin.type)).toBe(true);
		const error = logged.mock.calls.flat().find((argument) => argument instanceof PluginRegistryError);
		expect(error).toBeInstanceOf(PluginRegistryError);
		expect(error).toMatchObject({ pluginId: stackPlugin.manifest.id });
		expect((error as Error).message).toMatch(/web part/);
	});
});
