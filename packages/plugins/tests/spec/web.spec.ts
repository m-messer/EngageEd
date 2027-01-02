import { describe, expect, it } from "vitest";
import { type BundledWebPlugin, checkBundledWebPlugins, loadBundledWebPlugin } from "@engageed/plugin-sdk/web";
import * as list from "../../src/index.js";

/*
 * F14, slice move-maths (M1): @engageed/plugins/web lists the installed
 * types' web plugins in the same order, with the same ids, as PLUGINS. Each
 * entry is its plugin package's own web plugin.
 *
 * The list holds bundled entries (F18a): each spec reads an entry's plugin
 * through `loadBundledWebPlugin`.
 *
 * The web entry is looked up at run time, by path, so that before it exists
 * each test fails on what it checks instead of the file failing to load.
 */

interface WebListed {
	type: string;
	manifest: { id: string };
	web: unknown;
}

async function webEntries(): Promise<readonly BundledWebPlugin[]> {
	const entry = "../../src/web.js";
	const loaded = (await import(/* @vite-ignore */ entry).catch(() => {
		throw new Error("packages/plugins/src/web.ts does not exist yet");
	})) as Record<string, unknown>;
	if (!Array.isArray(loaded.WEB_PLUGINS)) {
		throw new Error("@engageed/plugins/web exports no WEB_PLUGINS array yet");
	}
	return loaded.WEB_PLUGINS as readonly BundledWebPlugin[];
}

async function webPlugins(): Promise<readonly WebListed[]> {
	const entries = await webEntries();
	return Promise.all(entries.map((entry) => loadBundledWebPlugin(entry) as unknown as Promise<WebListed>));
}

function serverPlugins(): readonly WebListed[] {
	return (list as unknown as { PLUGINS: readonly WebListed[] }).PLUGINS;
}

describe("WEB_PLUGINS (M1)", () => {
	it("lists the same ids as PLUGINS, in the same order", async () => {
		const web = await webPlugins();

		expect(web.map((plugin) => plugin.manifest.id)).toEqual(serverPlugins().map((plugin) => plugin.manifest.id));
		expect(web.map((plugin) => plugin.type)).toEqual(["io.github.m-messer.engageed.mcq", "io.github.m-messer.engageed.maths-expression", "io.github.m-messer.engageed.stack", "io.github.m-messer.engageed.short-answer", "io.github.m-messer.engageed.qa"]);
	});

	it("gives each entry a web part", async () => {
		for (const plugin of await webPlugins()) {
			expect(plugin.web).toBeTruthy();
		}
	});

	it("is frozen, so a type cannot be added at run time", async () => {
		expect(Object.isFrozen(await webEntries())).toBe(true);
	});

	it("has the mcq plugin package's mcqWebPlugin as its mcq entry", async () => {
		const web = await webPlugins();
		const packageEntry = "@engageed/plugin-mcq/web";
		const mcqPackage = (await import(/* @vite-ignore */ packageEntry).catch(() => {
			throw new Error("@engageed/plugin-mcq has no ./web entry yet");
		})) as Record<string, unknown>;

		expect(web[0]).toBe(mcqPackage.mcqWebPlugin);
	});

	it("has the Q&A slot's descriptor, labelled Q&A, at the place PLUGINS has it (F18)", async () => {
		const entries = await webEntries();
		const place = serverPlugins().findIndex((plugin) => plugin.type === "io.github.m-messer.engageed.qa");

		expect(place, "PLUGINS lists the Q&A slot").toBeGreaterThanOrEqual(0);
		expect(entries[place]?.descriptor).toEqual({ type: "io.github.m-messer.engageed.qa", label: "Q&A" });
	});

	it("loads the Q&A slot's web part through its entry, held to its descriptor (F18)", async () => {
		const entry = (await webEntries()).find((listed) => listed.descriptor.type === "io.github.m-messer.engageed.qa");
		expect(entry, "WEB_PLUGINS has a Q&A entry").toBeDefined();

		const plugin = await loadBundledWebPlugin(entry as BundledWebPlugin);

		expect(plugin.type).toBe("io.github.m-messer.engageed.qa");
		expect(plugin.web.label).toBe("Q&A");
		expect(typeof plugin.web.loadStudentComponents).toBe("function");
		expect(typeof plugin.web.loadInstructorComponents).toBe("function");
	});

	it("passes checkBundledWebPlugins, with the types in the order of PLUGINS", async () => {
		const registry = await checkBundledWebPlugins(await webEntries());

		expect(registry.plugins.map((plugin) => plugin.type)).toEqual(serverPlugins().map((plugin) => (plugin as unknown as { type: string }).type));
	});
});

describe("WEB_PLUGINS and the results flag (F19)", () => {
	// Every bundled type's results component honours showCorrect: false and
	// groupLimit, so the projector may draw its results before the answer is
	// revealed (ADR-017). The flag sits on the loaded web part, never on the
	// descriptor, which stays plain data of a type and a label (F18a).

	it("gives every bundled plugin's loaded web part resultsHideCorrect: true", async () => {
		const flags = (await webPlugins()).map((plugin) => [plugin.type, (plugin.web as { resultsHideCorrect?: unknown }).resultsHideCorrect]);

		expect(flags).toEqual(serverPlugins().map((plugin) => [plugin.type, true]));
	});

	it("keeps the flag off every descriptor", async () => {
		for (const entry of await webEntries()) {
			expect(Object.keys(entry.descriptor).sort(), entry.descriptor.type).toEqual(["label", "type"]);
		}
	});
});
