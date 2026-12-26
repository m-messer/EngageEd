import { describe, expect, it } from "vitest";
import { installedPluginsResponseSchema, pluginFilePath, pluginsChangedMessageSchema } from "../../src/index.js";

// The hash is a short one of the version's signed text: a plugin removed and installed again under the same version with other files gets other paths, which browsers cached for a year.
const essay = { id: "uk.ac.kcl.essay", version: "1.2.0", stylesheet: false, hash: "3f2a9c41d07b" };

describe("the installed plugins response", () => {
	it("takes the plugins installed beside the bundled ones, and none", () => {
		expect(installedPluginsResponseSchema.parse({ digest: "abc", plugins: [essay] }).plugins).toEqual([essay]);
		expect(installedPluginsResponseSchema.parse({ digest: "abc", plugins: [] }).plugins).toEqual([]);
	});

	it.each([
		["no digest", { plugins: [] }],
		["an empty digest", { digest: "", plugins: [] }],
		["a plugin with no version", { digest: "abc", plugins: [{ id: essay.id, stylesheet: false }] }],
		["a plugin that does not say whether it has a stylesheet", { digest: "abc", plugins: [{ id: essay.id, version: "1.2.0", hash: essay.hash }] }],
		["a plugin with no hash", { digest: "abc", plugins: [{ id: essay.id, version: "1.2.0", stylesheet: false }] }],
		["a plugin with an empty hash", { digest: "abc", plugins: [{ ...essay, hash: "" }] }],
	])("refuses %s", (_name, body) => {
		expect(installedPluginsResponseSchema.safeParse(body).success).toBe(false);
	});
});

describe("a plugin's file path", () => {
	it("names the plugin, its version, the hash of its files and the file", () => {
		expect(pluginFilePath(essay, "web.mjs")).toBe("/plugins/uk.ac.kcl.essay/1.2.0/3f2a9c41d07b/web.mjs");
	});

	it("differs for the same version with other files", () => {
		const other = { ...essay, hash: "8be0d6a1c2f9" };
		expect(pluginFilePath(other, "web.mjs")).not.toBe(pluginFilePath(essay, "web.mjs"));
	});

	it("escapes what a version may hold but a path segment may not hold as it is", () => {
		const built = { ...essay, version: "1.2.0+build/5" };
		expect(pluginFilePath(built, "web.mjs")).toBe("/plugins/uk.ac.kcl.essay/1.2.0%2Bbuild%2F5/3f2a9c41d07b/web.mjs");
	});
});

describe("the plugins changed message", () => {
	it("names the plugin that changed", () => {
		expect(pluginsChangedMessageSchema.parse({ pluginId: essay.id })).toEqual({ pluginId: essay.id });
		expect(pluginsChangedMessageSchema.safeParse({}).success).toBe(false);
	});
});
