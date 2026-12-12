import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sharedPlugin } from "../support/plugin.js";

/*
 * F14, slice move-mcq (M1): the multiple-choice plugin has a web entry,
 * `@engageed/plugin-mcq/web`, exporting `mcqWebPlugin` (a WebQuestionPlugin)
 * with the shared plugin's manifest and type. Its components live in the
 * plugin and its source reaches only the SDK, the shared package, Vue and
 * Vuetify (plus its own files).
 *
 * The entry is looked up at run time, by path, so that before it exists each
 * test fails on what it checks instead of the file failing to load. The
 * load() test imports the plugin's .vue files, so it needs the plugin's
 * Vitest config to support them (the Vue plugin and jsdom); until the
 * implementer adds that it fails either way.
 */

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(here, "../..");
const sourceRoot = join(pluginRoot, "src");

interface WebEntry {
	manifest: unknown;
	type: string;
	web: { load(): Promise<Record<string, unknown>> };
}

async function webPlugin(): Promise<WebEntry> {
	const entry = "../../src/web.js";
	const loaded = (await import(/* @vite-ignore */ entry).catch(() => {
		throw new Error("plugins/mcq/src/web.ts does not exist yet");
	})) as Record<string, unknown>;
	const found = loaded.mcqWebPlugin;
	if (found === undefined) {
		throw new Error("@engageed/plugin-mcq/web exports no mcqWebPlugin yet");
	}
	return found as WebEntry;
}

function sourceFiles(directory: string): string[] {
	return readdirSync(directory).flatMap((name) => {
		const path = join(directory, name);
		return statSync(path).isDirectory() ? sourceFiles(path) : [path];
	});
}

describe("the mcq plugin's web entry (M1)", () => {
	it("is exported from the package as ./web, with types", () => {
		const manifest = JSON.parse(readFileSync(join(pluginRoot, "package.json"), "utf8")) as {
			exports: Record<string, { types?: string; default?: string } | undefined>;
		};

		expect(manifest.exports["./web"]).toEqual({ types: "./dist/web.d.ts", default: "./dist/web.js" });
	});

	it("exports mcqWebPlugin with the shared plugin's manifest and type", async () => {
		const web = await webPlugin();

		expect(web.manifest).toEqual(sharedPlugin().manifest);
		expect(web.type).toBe("mcq");
	});

	it("loads five components: summary, editor, answer, feedback and results", async () => {
		const web = await webPlugin();

		const components = await web.web.load();

		expect(Object.keys(components).sort()).toEqual(["answer", "editor", "feedback", "results", "summary"]);
		for (const component of Object.values(components)) {
			expect(component).toBeTruthy();
		}
	});
});

describe("the mcq plugin's imports (M1)", () => {
	it("are only the plugin SDK, the shared package, vue, vuetify, zod, node built-ins and its own files", () => {
		const allowed = /^(@engageed\/plugin-sdk(\/[\w-]+)?|@engageed\/shared|vue|vuetify(\/[\w./-]+)?|zod|node:[\w/]+|\.{1,2}\/.*)$/;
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

	it("include the question components, which means src holds .vue files", () => {
		const components = sourceFiles(sourceRoot)
			.filter((file) => file.endsWith(".vue"))
			.map((file) => file.slice(file.lastIndexOf("/") + 1))
			.sort();

		expect(components).toEqual(["McqAnswer.vue", "McqEditor.vue", "McqFeedback.vue", "McqResults.vue", "McqSummary.vue"]);
	});
});
