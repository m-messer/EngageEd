import { describe, expect, it } from "vitest";
import * as list from "../../src/index.js";

/*
 * F14, slice move-mcq (M1): @engageed/plugins/web lists the web plugins of the
 * types already moved into plugin packages, in PLUGINS' order and with its
 * ids, as a prefix of it. The mcq entry is the plugin package's own
 * mcqWebPlugin. A package cannot import apps/web, so until slice move-maths
 * moves them the two maths types are added by apps/web's registry, and that
 * slice makes this list match PLUGINS in full.
 *
 * The web entry is looked up at run time, by path, so that before it exists
 * each test fails on what it checks instead of the file failing to load.
 */

interface WebListed {
	type: string;
	manifest: { id: string };
	web: unknown;
}

async function webPlugins(): Promise<readonly WebListed[]> {
	const entry = "../../src/web.js";
	const loaded = (await import(/* @vite-ignore */ entry).catch(() => {
		throw new Error("packages/plugins/src/web.ts does not exist yet");
	})) as Record<string, unknown>;
	if (!Array.isArray(loaded.WEB_PLUGINS)) {
		throw new Error("@engageed/plugins/web exports no WEB_PLUGINS array yet");
	}
	return loaded.WEB_PLUGINS as WebListed[];
}

function serverPlugins(): readonly WebListed[] {
	return (list as unknown as { PLUGINS: readonly WebListed[] }).PLUGINS;
}

describe("WEB_PLUGINS (M1)", () => {
	it("lists the moved types with PLUGINS' ids, in its order", async () => {
		const web = await webPlugins();
		const serverIds = serverPlugins().map((plugin) => plugin.manifest.id);

		expect(web.map((plugin) => plugin.manifest.id)).toEqual(serverIds.slice(0, web.length));
		expect(web.map((plugin) => plugin.type)).toEqual(["mcq"]);
	});

	it("gives each entry a web part", async () => {
		for (const plugin of await webPlugins()) {
			expect(plugin.web).toBeTruthy();
		}
	});

	it("is frozen, so a type cannot be added at run time", async () => {
		expect(Object.isFrozen(await webPlugins())).toBe(true);
	});

	it("has the mcq plugin package's mcqWebPlugin as its mcq entry", async () => {
		const web = await webPlugins();
		const packageEntry = "@engageed/plugin-mcq/web";
		const mcqPackage = (await import(/* @vite-ignore */ packageEntry).catch(() => {
			throw new Error("@engageed/plugin-mcq has no ./web entry yet");
		})) as Record<string, unknown>;

		expect(web[0]).toBe(mcqPackage.mcqWebPlugin);
	});
});
