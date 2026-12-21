import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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

const ALLOWED = /^(@engageed\/plugin-sdk(\/[\w-]+)?|vue|vuetify(\/[\w./-]+)?|zod|node:[\w/]+|\.{1,2}\/.*)$/;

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
			for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)) {
				if (!ALLOWED.test(match[1])) {
					found.push(`${file.slice(repositoryRoot.length + 1)}: ${match[1]}`);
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
