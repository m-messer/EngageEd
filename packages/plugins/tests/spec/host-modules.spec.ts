import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isWebHostModule, WEB_HOST_MODULES } from "@engageed/plugin-sdk";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/*
 * The SDK lists by name the modules an installed plugin's browser code may
 * import from the host (ADR-016), and has no Vuetify of its own to read them
 * from. This holds the list to the Vuetify the app is built with, and to
 * what the bundled plugins' built web entries import.
 */

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const vuetifyComponents = join(repositoryRoot, "node_modules/vuetify/lib/components");
const PREFIX = "vuetify/components/";

/** The folders of Vuetify's components that its own index exports. */
function publicComponents(): string[] {
	const index = readFileSync(join(vuetifyComponents, "index.js"), "utf8");
	return readdirSync(vuetifyComponents).filter((name) => index.includes(`"./${name}/index.js"`));
}

/** The specifier of every import in a plugin's built web entry and its chunks. */
function builtWebImports(plugin: string): string[] {
	const dist = join(repositoryRoot, "plugins", plugin, "dist");
	const serverFiles = readdirSync(join(repositoryRoot, "plugins", plugin, "src"))
		.filter((name) => name.endsWith(".ts") && name !== "web.ts")
		.map((name) => name.replace(".ts", ".js"));
	return readdirSync(dist)
		.filter((name) => name.endsWith(".js") && !serverFiles.includes(name))
		.flatMap((name) => ts.preProcessFile(readFileSync(join(dist, name), "utf8"), true, true).importedFiles)
		.map((imported) => imported.fileName)
		.filter((specifier) => !specifier.startsWith("."));
}

describe("the host modules an installed plugin may import", () => {
	it("name every public component of the Vuetify the app is built with, and no other", () => {
		const listed = WEB_HOST_MODULES.filter((specifier) => specifier.startsWith(PREFIX)).map((specifier) => specifier.slice(PREFIX.length));
		expect(publicComponents().length).toBeGreaterThan(0);
		expect([...listed].sort()).toEqual(publicComponents().sort());
	});

	// A plugin's web entry is its src/web.ts: a plugin whose web part is still to be written has nothing to check yet.
	it.each(readdirSync(join(repositoryRoot, "plugins")).filter((name) => existsSync(join(repositoryRoot, "plugins", name, "src", "web.ts"))))(
		"cover what the web entry of %s imports, but for zod, which an archive carries itself",
		(plugin) => {
			const imports = builtWebImports(plugin);
			expect(imports).toContain("vue");
			expect(imports.filter((specifier) => specifier !== "zod" && !isWebHostModule(specifier))).toEqual([]);
		},
	);
});
