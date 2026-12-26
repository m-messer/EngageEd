import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sharedPlugin } from "../support/plugin.js";

/*
 * F14, slice move-maths (M1): the maths expression plugin has a web entry,
 * `@engageed/plugin-maths-expression/web`, exporting `mathsExpressionWebPlugin` (a WebQuestionPlugin)
 * with the shared plugin's manifest and type. Its components live in the
 * plugin, its source reaches only the SDK, the shared package, the checkers
 * package, Vue and Vuetify (plus its own files), and its checker adapter is
 * its own file in the plugin rather than a re-export of the one in
 * @engageed/checkers.
 *
 * The entry is looked up at run time, by path, so that before it exists each
 * test fails on what it checks instead of the file failing to load. The
 * loader tests import the plugin's .vue files, so they need the plugin's
 * Vitest config to support them (the Vue plugin and jsdom); until the
 * implementer adds that they fail either way.
 */

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(here, "../..");
const sourceRoot = join(pluginRoot, "src");

interface WebEntry {
	manifest: unknown;
	type: string;
	web: {
		loadStudentComponents(): Promise<Record<string, unknown>>;
		loadInstructorComponents(): Promise<Record<string, unknown>>;
	};
}

async function webPlugin(): Promise<WebEntry> {
	const entry = "../../src/web.js";
	const loaded = (await import(/* @vite-ignore */ entry).catch(() => {
		throw new Error("plugins/maths-expression/src/web.ts does not exist yet");
	})) as Record<string, unknown>;
	const found = loaded.mathsExpressionWebPlugin;
	if (found === undefined) {
		throw new Error("@engageed/plugin-maths-expression/web exports no mathsExpressionWebPlugin yet");
	}
	return found as WebEntry;
}

function sourceFiles(directory: string): string[] {
	return readdirSync(directory).flatMap((name) => {
		const path = join(directory, name);
		return statSync(path).isDirectory() ? sourceFiles(path) : [path];
	});
}

describe("the maths expression plugin's web entry (M1)", () => {
	it("is exported from the package as ./web, with types", () => {
		const manifest = JSON.parse(readFileSync(join(pluginRoot, "package.json"), "utf8")) as {
			exports: Record<string, { types?: string; default?: string } | undefined>;
		};

		expect(manifest.exports["./web"]).toEqual({ types: "./dist/web.d.ts", default: "./dist/web.js" });
	});

	it("exports mathsExpressionWebPlugin with the shared plugin's manifest and type", async () => {
		const web = await webPlugin();

		expect(web.manifest).toEqual(sharedPlugin().manifest);
		expect(web.type).toBe("io.github.m-messer.engageed.maths-expression");
	});

	it("loads the student's two components: answer and feedback", async () => {
		const web = await webPlugin();

		const components = await web.web.loadStudentComponents();

		expect(Object.keys(components).sort()).toEqual(["answer", "feedback"]);
		for (const component of Object.values(components)) {
			expect(component).toBeTruthy();
		}
	});

	it("loads the instructor's three components: summary, editor and results", async () => {
		const web = await webPlugin();

		const components = await web.web.loadInstructorComponents();

		expect(Object.keys(components).sort()).toEqual(["editor", "results", "summary"]);
		for (const component of Object.values(components)) {
			expect(component).toBeTruthy();
		}
	});
});

describe("the maths expression plugin's imports (M1)", () => {
	it("are only the plugin SDK, the shared and checkers packages, vue, vuetify, zod, node built-ins and its own files", () => {
		const allowed =
			/^(@engageed\/plugin-sdk(\/[\w-]+)?|@engageed\/shared|@engageed\/checkers|vue|vuetify(\/[\w./-]+)?|zod|node:[\w/]+|\.{1,2}\/.*)$/;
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

		expect(components).toEqual(["MathsExpressionAnswer.vue", "MathsExpressionEditor.vue", "MathsExpressionFeedback.vue", "MathsExpressionResults.vue", "MathsExpressionSummary.vue"]);
	});
});

describe("the maths expression plugin's checker adapter (M1)", () => {
	it("is a file of the plugin, src/checker.ts, exporting createMathsExpressionChecker", async () => {
		expect(existsSync(join(sourceRoot, "checker.ts"))).toBe(true);
		const entry = "../../src/checker.js";
		const adapter = (await import(/* @vite-ignore */ entry).catch(() => ({}))) as Record<string, unknown>;

		expect(typeof adapter.createMathsExpressionChecker).toBe("function");
	});

	it("is no longer taken from @engageed/checkers by the server part", () => {
		const text = readFileSync(join(sourceRoot, "server.ts"), "utf8");
		const fromCheckers = [...text.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["']@engageed\/checkers["']/g)].flatMap((match) =>
			match[1].split(",").map((name) => name.replace(/^\s*type\s+/, "").trim()),
		);

		expect(fromCheckers).not.toContain("createMathsExpressionChecker");
		expect(fromCheckers).not.toContain("MATHS_EXPRESSION_TRANSPORTS");
	});
});
