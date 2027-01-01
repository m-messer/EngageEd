import { type BundledWebPlugin, loadBundledWebPlugin } from "@engageed/plugin-sdk/web";
import { describe, expect, it } from "vitest";

/*
 * F14, slice move-maths (M1): the maths expression and STACK entries of
 * WEB_PLUGINS are their plugin packages' own web plugins. Looked up at run
 * time so each test fails on what it checks while the entries are missing.
 */

async function importByName(name: string): Promise<Record<string, unknown>> {
	return (await import(/* @vite-ignore */ name).catch(() => {
		throw new Error(`${name} has no ./web entry yet`);
	})) as Record<string, unknown>;
}

async function webPlugins(): Promise<readonly unknown[]> {
	const entry = "../../src/web.js";
	const loaded = (await import(/* @vite-ignore */ entry)) as { WEB_PLUGINS: readonly BundledWebPlugin[] };
	return Promise.all(loaded.WEB_PLUGINS.map((entry) => loadBundledWebPlugin(entry)));
}

describe("WEB_PLUGINS' maths entries (M1)", () => {
	it("has the maths expression plugin package's mathsExpressionWebPlugin as its second entry", async () => {
		const packageEntry = await importByName("@engageed/plugin-maths-expression/web");

		expect((await webPlugins())[1]).toBe(packageEntry.mathsExpressionWebPlugin);
		expect(packageEntry.mathsExpressionWebPlugin).toBeDefined();
	});

	it("has the STACK plugin package's stackWebPlugin as its third entry", async () => {
		const packageEntry = await importByName("@engageed/plugin-stack/web");

		expect((await webPlugins())[2]).toBe(packageEntry.stackWebPlugin);
		expect(packageEntry.stackWebPlugin).toBeDefined();
	});
});
