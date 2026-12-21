// @vitest-environment node
import { PluginRegistryError } from "@engageed/plugin-sdk";
import { describe, expect, test, vi } from "vitest";

// The web registry is built through the SDK's createWebRegistry, so an
// installed plugin with no web part stops the app's start, naming the
// plugin, instead of failing the first view of one of its questions. The
// STACK entry is replaced here by its plugin without the web part. It runs in
// Node, where vitest.setup.ts leaves the registry alone, as its import fails.

vi.mock("../../../src/question-types/stack", async () => {
	const { stackPlugin } = await import("@engageed/plugin-stack");
	return { stack: { ...stackPlugin } };
});

describe("the web registry", () => {
	test("refuses an installed plugin with no web part, naming it", async () => {
		const { stackPlugin } = await import("@engageed/plugin-stack");

		const loading = import("../../../src/question-types");

		await expect(loading).rejects.toBeInstanceOf(PluginRegistryError);
		await expect(loading).rejects.toMatchObject({ pluginId: stackPlugin.manifest.id });
		await expect(loading).rejects.toThrow(/web part/);
	});
});
