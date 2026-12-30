import { describe, expect, it, vi } from "vitest";
import { defineComponent } from "vue";
import { PluginRegistryError } from "../../src/errors.js";
import { SHORT_TYPE, shortCheckedPlugin, shortCheckedSharingEnvName, shortPlugin, shortWithBadVersion } from "../../src/testing.js";
import type { WebQuestionPlugin } from "../../src/web.js";
import * as webModule from "../../src/web.js";

// A bundled plugin's web part is loaded on demand, so the web app holds an
// entry for it: plain data that names it (its descriptor) and a function that
// loads it. The functions are looked up when a test runs, so a missing export
// fails that test with a clear message instead of stopping the file loading.

interface Descriptor {
	type: string;
	label: string;
}

interface Entry {
	descriptor: Descriptor;
	load(): Promise<WebQuestionPlugin>;
}

interface BundledApi {
	defineBundledWebPlugin(descriptor: Descriptor, load: () => Promise<WebQuestionPlugin>): Entry;
	loadBundledWebPlugin(entry: Entry): Promise<WebQuestionPlugin>;
	checkBundledWebPlugins(entries: readonly Entry[]): Promise<unknown>;
}

/** The bundled-entry functions of the web entry point, or a failure naming the first one it lacks. */
function bundled(): BundledApi {
	const exported = webModule as unknown as Record<string, unknown>;
	for (const name of ["defineBundledWebPlugin", "loadBundledWebPlugin", "checkBundledWebPlugins"]) {
		if (typeof exported[name] !== "function") {
			throw new Error(`@engageed/plugin-sdk/web does not export ${name}`);
		}
	}
	return exported as unknown as BundledApi;
}

const renders = defineComponent({ name: "RendersNothing", setup: () => () => null });

const SHORT_LABEL = "Short answer";

/** The web part of the fake plugin, labelled `label`. */
function webPart(label: string): WebQuestionPlugin["web"] {
	return {
		label,
		noun: "short-answer question",
		emptyDraft: () => ({ answer: "" }),
		toDraft: () => ({ answer: "" }),
		toContent: (draft: unknown) => draft,
		loadStudentComponents: async () => ({ answer: renders, feedback: renders }),
		loadInstructorComponents: async () => ({ summary: renders, editor: renders, results: renders }),
	};
}

/** The fake plugin as the browser sees it, under another shape of the server plugin when given, keeping every part that plugin has. */
function webPlugin(base: { manifest: unknown; type: string; shared: unknown } = shortPlugin, label = SHORT_LABEL): WebQuestionPlugin {
	return { ...base, web: webPart(label) } as unknown as WebQuestionPlugin;
}

const shortWeb = webPlugin();

/** An entry for `plugin`, built by hand so its test does not depend on `defineBundledWebPlugin`. */
function entryFor(plugin: WebQuestionPlugin, descriptor: Descriptor = { type: plugin.type, label: plugin.web?.label ?? SHORT_LABEL }): Entry {
	return { descriptor, load: async () => plugin };
}

/** What the promise rejected with, or a failure when it resolved. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected the call to reject");
}

/** A refusal is a `PluginRegistryError` that names the plugin by its type in the message and as `pluginId`. */
function expectRefusalNaming(error: unknown, type: string): void {
	expect(error).toBeInstanceOf(PluginRegistryError);
	expect((error as PluginRegistryError).pluginId).toBe(type);
	expect((error as Error).message).toContain(type);
}

describe("defineBundledWebPlugin", () => {
	it("returns an entry holding the descriptor and the loader it was given", () => {
		const descriptor = { type: SHORT_TYPE, label: SHORT_LABEL };
		const load = async () => shortWeb;

		const entry = bundled().defineBundledWebPlugin(descriptor, load);

		expect(entry.descriptor).toEqual({ type: SHORT_TYPE, label: SHORT_LABEL });
		expect(entry.load).toBe(load);
	});

	it("freezes the entry", () => {
		const entry = bundled().defineBundledWebPlugin({ type: SHORT_TYPE, label: SHORT_LABEL }, async () => shortWeb);

		expect(Object.isFrozen(entry)).toBe(true);
	});

	it("does not call the loader", () => {
		const load = vi.fn(async () => shortWeb);

		bundled().defineBundledWebPlugin({ type: SHORT_TYPE, label: SHORT_LABEL }, load);

		expect(load).not.toHaveBeenCalled();
	});
});

describe("loadBundledWebPlugin", () => {
	it("calls the loader and resolves the plugin it gives", async () => {
		const load = vi.fn(async () => shortWeb);
		const entry = entryFor(shortWeb);
		entry.load = load;

		const plugin = await bundled().loadBundledWebPlugin(entry);

		expect(plugin).toBe(shortWeb);
		expect(load).toHaveBeenCalledTimes(1);
	});

	it("refuses a plugin whose type differs from the descriptor's, naming the descriptor's type", async () => {
		const entry = entryFor(shortWeb, { type: "org.example.another", label: SHORT_LABEL });

		expectRefusalNaming(await rejectionOf(bundled().loadBundledWebPlugin(entry)), "org.example.another");
	});

	it("refuses a plugin whose web label differs from the descriptor's, naming the type", async () => {
		const entry = entryFor(shortWeb, { type: SHORT_TYPE, label: "Another label" });

		expectRefusalNaming(await rejectionOf(bundled().loadBundledWebPlugin(entry)), SHORT_TYPE);
	});

	it("refuses a plugin with no web part, naming the type", async () => {
		const { web: _web, ...withoutWeb } = shortWeb;
		const entry = entryFor(withoutWeb as unknown as WebQuestionPlugin, { type: SHORT_TYPE, label: SHORT_LABEL });

		expectRefusalNaming(await rejectionOf(bundled().loadBundledWebPlugin(entry)), SHORT_TYPE);
	});

	it("refuses a loader that resolves no plugin at all, naming the type", async () => {
		for (const nothing of [undefined, null]) {
			const entry: Entry = { descriptor: { type: SHORT_TYPE, label: SHORT_LABEL }, load: async () => nothing as unknown as WebQuestionPlugin };

			expectRefusalNaming(await rejectionOf(bundled().loadBundledWebPlugin(entry)), SHORT_TYPE);
		}
	});

	it("rejects with the loader's own error, the same object", async () => {
		const failure = new Error("the chunk could not be fetched");
		const entry: Entry = {
			descriptor: { type: SHORT_TYPE, label: SHORT_LABEL },
			load: async () => {
				throw failure;
			},
		};

		expect(await rejectionOf(bundled().loadBundledWebPlugin(entry))).toBe(failure);
	});

	it("rejects with the same object when the loader rejects with something that is not an error", async () => {
		const failure = { reason: "offline" };
		const entry: Entry = { descriptor: { type: SHORT_TYPE, label: SHORT_LABEL }, load: () => Promise.reject(failure) };

		expect(await rejectionOf(bundled().loadBundledWebPlugin(entry))).toBe(failure);
	});
});

describe("checkBundledWebPlugins", () => {
	it("resolves the registry of the loaded plugins, in the entries' order", async () => {
		const checked = webPlugin(shortCheckedPlugin, "Checked short answer");
		const entries = [entryFor(checked), entryFor(shortWeb)];

		const registry = (await bundled().checkBundledWebPlugins(entries)) as { plugins: readonly { type: string }[] };

		expect(registry.plugins.map((plugin) => plugin.type)).toEqual([checked.type, SHORT_TYPE]);
	});

	it("loads every entry once", async () => {
		const first = entryFor(shortWeb);
		const second = entryFor(webPlugin(shortCheckedPlugin, "Checked short answer"));
		first.load = vi.fn(first.load);
		second.load = vi.fn(second.load);

		await bundled().checkBundledWebPlugins([first, second]);

		expect(first.load).toHaveBeenCalledTimes(1);
		expect(second.load).toHaveBeenCalledTimes(1);
	});

	it("refuses two entries with one type, naming it, before loading any", async () => {
		const first = entryFor(shortWeb);
		const second = entryFor(shortWeb);
		const other = entryFor(webPlugin(shortCheckedPlugin, "Checked short answer"));
		const loads = [first, second, other].map((entry) => {
			entry.load = vi.fn(entry.load);
			return entry.load;
		});

		const error = await rejectionOf(bundled().checkBundledWebPlugins([first, other, second]));

		expectRefusalNaming(error, SHORT_TYPE);
		for (const load of loads) {
			expect(load).not.toHaveBeenCalled();
		}
	});

	it("refuses an entry that disagrees with its descriptor, naming the type", async () => {
		const entry = entryFor(shortWeb, { type: SHORT_TYPE, label: "Another label" });

		expectRefusalNaming(await rejectionOf(bundled().checkBundledWebPlugins([entry])), SHORT_TYPE);
	});

	it("rejects with the loader's own error when an entry fails to load", async () => {
		const failure = new Error("the chunk could not be fetched");
		const failing: Entry = {
			descriptor: { type: SHORT_TYPE, label: SHORT_LABEL },
			load: async () => {
				throw failure;
			},
		};

		expect(await rejectionOf(bundled().checkBundledWebPlugins([failing]))).toBe(failure);
	});

	it("runs the registry's checks: a malformed manifest rejects, naming the plugin", async () => {
		const malformed = webPlugin(shortWithBadVersion, "Short answer");

		const error = await rejectionOf(bundled().checkBundledWebPlugins([entryFor(malformed)]));

		expect(error).toBeInstanceOf(PluginRegistryError);
		expect((error as Error).message).toContain(shortWithBadVersion.manifest.id);
	});

	it("runs the registry's checks: clashing checker names reject, naming the plugin", async () => {
		const first = webPlugin(shortCheckedPlugin, "Checked short answer");
		const second = webPlugin(shortCheckedSharingEnvName, "Another checked short answer");

		const error = await rejectionOf(bundled().checkBundledWebPlugins([entryFor(first), entryFor(second)]));

		expect(error).toBeInstanceOf(PluginRegistryError);
		expect((error as Error).message).toContain(shortCheckedSharingEnvName.manifest.id);
	});

	it("resolves an empty registry for no entries", async () => {
		const registry = (await bundled().checkBundledWebPlugins([])) as { plugins: readonly unknown[] };

		expect(registry.plugins).toEqual([]);
	});
});
