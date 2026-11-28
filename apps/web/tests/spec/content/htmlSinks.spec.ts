import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// ADR-005: RichText and MathsLatex are the only places in the web app that
// set HTML from a string. Everything else interpolates text, which Vue escapes.

const sourceRoot = resolve(import.meta.dirname, "../../../src");

/** Every .vue and .ts file under src, as paths relative to src with forward slashes. */
function sourceFiles(directory = sourceRoot): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			files.push(...sourceFiles(path));
		} else if (/\.(vue|ts|tsx|js)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
			files.push(relative(sourceRoot, path).split("\\").join("/"));
		}
	}
	return files.sort();
}

function filesMatching(pattern: RegExp): string[] {
	return sourceFiles().filter((file) => pattern.test(readFileSync(join(sourceRoot, file), "utf8")));
}

describe("setting HTML from a string", () => {
	it("happens through v-html only in components/MathsLatex.vue and components/RichText.vue", () => {
		expect(filesMatching(/\bv-html\b/)).toEqual(["components/MathsLatex.vue", "components/RichText.vue"]);
	});

	it("is never done with innerHTML, outerHTML or insertAdjacentHTML outside the rendering pipeline", () => {
		const allowed = (file: string) => file === "components/RichText.vue" || file === "components/MathsLatex.vue" || file.startsWith("content/");
		expect(filesMatching(/\b(innerHTML|outerHTML|insertAdjacentHTML)\b/).filter((file) => !allowed(file))).toEqual([]);
	});
});
