import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/*
 * A plugin imports only the SDK (ADR-015): everything it takes from core's
 * shared contract or the checker contract comes through @engageed/plugin-sdk
 * and its entries (./server, ./web, ./maths, ./testing). So no bundled
 * plugin's source names @engageed/shared, @engageed/checkers or any other
 * package of core's, and no plugin depends on them at run time. Besides the
 * SDK, a plugin's source may import Vue, Vuetify, zod, Node's built-ins (for
 * the server entry, which runs only in Node) and its own files.
 */

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

const pluginFolders = readdirSync(join(repositoryRoot, "plugins"), { withFileTypes: true })
	.filter((entry) => entry.isDirectory())
	.map((entry) => `plugins/${entry.name}`);

const ALLOWED_PACKAGES = ["@engageed/plugin-sdk", "vue", "vuetify", "zod"];
const ALLOWED_PREFIXES = ["@engageed/plugin-sdk/", "vuetify/", "node:", "./", "../"];

function isAllowed(specifier: string): boolean {
	return ALLOWED_PACKAGES.includes(specifier) || ALLOWED_PREFIXES.some((prefix) => specifier.startsWith(prefix));
}

/** The specifier of every static and dynamic import and re-export, read by TypeScript's own scanner. */
function importedSpecifiers(text: string): string[] {
	return ts.preProcessFile(text, true, true).importedFiles.map((imported) => imported.fileName);
}

function sourceFiles(directory: string): string[] {
	return readdirSync(directory).flatMap((name) => {
		const path = join(directory, name);
		return statSync(path).isDirectory() ? sourceFiles(path) : [path];
	});
}

describe("the bundled plugins' imports", () => {
	it("finds the plugins", () => {
		expect(pluginFolders.length).toBeGreaterThan(0);
	});

	it.each(pluginFolders)("of %s are only the SDK, vue, vuetify, zod, node built-ins and its own files", (folder) => {
		const found: string[] = [];
		for (const file of sourceFiles(join(repositoryRoot, folder, "src"))) {
			const text = readFileSync(file, "utf8");
			for (const specifier of importedSpecifiers(text)) {
				if (!isAllowed(specifier)) {
					found.push(`${file.slice(repositoryRoot.length + 1)}: ${specifier}`);
				}
			}
		}

		expect(found).toEqual([]);
	});

	it.each(pluginFolders)("leave core's packages out of the dependencies of %s", (folder) => {
		const manifest = JSON.parse(readFileSync(join(repositoryRoot, folder, "package.json"), "utf8")) as {
			dependencies?: Record<string, string>;
		};

		const core = Object.keys(manifest.dependencies ?? {}).filter((name) => name.startsWith("@engageed/") && name !== "@engageed/plugin-sdk");

		expect(core).toEqual([]);
	});
});
