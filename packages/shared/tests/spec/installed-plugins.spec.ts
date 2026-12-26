import { describe, expect, it } from "vitest";
import { installedPluginsResponseSchema, pluginFilePath, pluginsChangedMessageSchema } from "../../src/index.js";

const essay = { id: "uk.ac.kcl.essay", version: "1.2.0", stylesheet: false };

describe("the installed plugins response", () => {
	it("takes the plugins installed beside the bundled ones, and none", () => {
		expect(installedPluginsResponseSchema.parse({ digest: "abc", plugins: [essay] }).plugins).toEqual([essay]);
		expect(installedPluginsResponseSchema.parse({ digest: "abc", plugins: [] }).plugins).toEqual([]);
	});

	it.each([
		["no digest", { plugins: [] }],
		["an empty digest", { digest: "", plugins: [] }],
		["a plugin with no version", { digest: "abc", plugins: [{ id: essay.id, stylesheet: false }] }],
		["a plugin that does not say whether it has a stylesheet", { digest: "abc", plugins: [{ id: essay.id, version: "1.2.0" }] }],
	])("refuses %s", (_name, body) => {
		expect(installedPluginsResponseSchema.safeParse(body).success).toBe(false);
	});
});

describe("a plugin's file path", () => {
	it("names the plugin, its version and the file", () => {
		expect(pluginFilePath(essay, "web.mjs")).toBe("/plugins/uk.ac.kcl.essay/1.2.0/web.mjs");
	});

	it("escapes what a version may hold but a path segment may not hold as it is", () => {
		expect(pluginFilePath({ id: essay.id, version: "1.2.0+build/5" }, "web.mjs")).toBe(
			"/plugins/uk.ac.kcl.essay/1.2.0%2Bbuild%2F5/web.mjs",
		);
	});
});

describe("the plugins changed message", () => {
	it("names the plugin that changed", () => {
		expect(pluginsChangedMessageSchema.parse({ pluginId: essay.id })).toEqual({ pluginId: essay.id });
		expect(pluginsChangedMessageSchema.safeParse({}).success).toBe(false);
	});
});
