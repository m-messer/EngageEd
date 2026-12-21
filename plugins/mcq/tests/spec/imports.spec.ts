import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * A plugin imports only the SDK (ADR-015): everything it takes from core's
 * shared contract or the checker contract comes through @engageed/plugin-sdk
 * and its entries, so the plugin's source names neither @engageed/shared nor
 * @engageed/checkers, and its package does not depend on them. Node's
 * built-ins are allowed for the server entry, which runs only in Node.
 */

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(here, "../..");
const sourceRoot = join(pluginRoot, "src");

function sourceFiles(directory: string): string[] {
	return readdirSync(directory).flatMap((name) => {
		const path = join(directory, name);
		return statSync(path).isDirectory() ? sourceFiles(path) : [path];
	});
}

describe("the mcq plugin's imports", () => {
	it("are only the plugin SDK and its entries, vue, vuetify, zod, node built-ins and its own files", () => {
		const allowed = /^(@engageed\/plugin-sdk(\/[\w-]+)?|vue|vuetify(\/[\w./-]+)?|zod|node:[\w/]+|\.{1,2}\/.*)$/;
		const found: string[] = [];
		for (const file of sourceFiles(sourceRoot)) {
			const text = readFileSync(file, "utf8");
			for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)) {
				if (!allowed.test(match[1])) {
					found.push(`${file.slice(pluginRoot.length + 1)}: ${match[1]}`);
				}
			}
		}

		expect(found).toEqual([]);
	});

	it("leave the shared and checkers packages out of the plugin's dependencies", () => {
		const manifest = JSON.parse(readFileSync(join(pluginRoot, "package.json"), "utf8")) as {
			dependencies?: Record<string, string>;
		};

		expect(Object.keys(manifest.dependencies ?? {})).not.toContain("@engageed/shared");
		expect(Object.keys(manifest.dependencies ?? {})).not.toContain("@engageed/checkers");
	});
});
