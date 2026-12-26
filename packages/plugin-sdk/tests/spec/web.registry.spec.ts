import { describe, expect, it } from "vitest";
import { defineComponent } from "vue";
import { PluginRegistryError } from "../../src/errors.js";
import { SHORT_TYPE, shortPlugin } from "../../src/testing.js";
import { createWebRegistry, type WebQuestionPlugin } from "../../src/web.js";

// The web app builds its registry through `createWebRegistry`, so a plugin
// with no web part stops the app's start instead of failing the first view
// of one of its questions, as `createServerRegistry` does for a plugin with
// no server part.

const renders = defineComponent({ name: "RendersNothing", setup: () => () => null });

/** The short answer plugin as the browser sees it: its manifest and shared part, with a web part. */
const shortWeb = {
	manifest: shortPlugin.manifest,
	type: shortPlugin.type,
	shared: shortPlugin.shared,
	web: {
		label: "Short answer",
		noun: "short-answer question",
		emptyDraft: () => ({ answer: "" }),
		toDraft: () => ({ answer: "" }),
		toContent: (draft: unknown) => draft,
		loadStudentComponents: async () => ({ answer: renders, feedback: renders }),
		loadInstructorComponents: async () => ({ summary: renders, editor: renders, results: renders }),
	},
} as unknown as WebQuestionPlugin;

/** What the call threw, or a failure when it threw nothing. */
function thrownBy(call: () => unknown): unknown {
	try {
		call();
	} catch (error) {
		return error;
	}
	throw new Error("expected the call to throw");
}

/** The refusal names the plugin by its id, both in the message and as `pluginId`. */
function expectRefusalNaming(error: unknown, pluginId: string): void {
	expect(error).toBeInstanceOf(PluginRegistryError);
	expect((error as PluginRegistryError).pluginId).toBe(pluginId);
	expect((error as Error).message).toContain(pluginId);
	expect((error as Error).message).toContain("web part");
}

describe("createWebRegistry", () => {
	it("builds the registry of web plugins, in their order", () => {
		const registry = createWebRegistry([shortWeb]);

		expect(registry.plugins.map((plugin) => plugin.type)).toEqual([SHORT_TYPE]);
	});

	it("refuses a plugin with no web part, naming it", () => {
		const { web: _web, ...withoutWeb } = shortWeb;

		expectRefusalNaming(thrownBy(() => createWebRegistry([withoutWeb as unknown as WebQuestionPlugin])), shortPlugin.manifest.id);
	});

	it("refuses a web part the plugin only inherits, naming it", () => {
		const inheriting = Object.create(shortWeb) as WebQuestionPlugin;
		const { web: _inherited, ...ownParts } = shortWeb;
		Object.assign(inheriting, ownParts);

		expectRefusalNaming(thrownBy(() => createWebRegistry([inheriting])), shortPlugin.manifest.id);
	});

	it("leaves the shared registry's refusals to it: a web part without its student loader", () => {
		const { loadStudentComponents: _loader, ...webWithoutLoader } = shortWeb.web;
		const broken = { ...shortWeb, web: webWithoutLoader } as unknown as WebQuestionPlugin;

		expect(thrownBy(() => createWebRegistry([broken]))).toBeInstanceOf(PluginRegistryError);
	});
});
