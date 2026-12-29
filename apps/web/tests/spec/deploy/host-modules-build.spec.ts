// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import { join, resolve } from "node:path";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { importMapPosition, importMapsOf, importMapTargets, withoutImportMaps } from "../../importMap";

/*
 * F15, slice host-modules (ADR-016): the web app's build gives an installed
 * plugin the app's own Vue, Vuetify and SDK. For each module the import map
 * names it emits a small file of that fixed name under /plugin-host/ that
 * re-exports the app's copy from its build output, and one stylesheet with
 * the CSS of Vuetify's components. Nothing of it loads while no plugin is
 * installed: the page links neither, and only the import map names them.
 *
 * This builds the app into a folder of its own, as the web image does.
 */

const webRoot = resolve(import.meta.dirname, "../../..");
const viteBin = resolve(webRoot, "../../node_modules/vite/bin/vite.js");
const HOST_FOLDER = "plugin-host";

/** Small enough that a file re-exports another, too small to hold Vue or a component itself. */
const HOST_FILE_MAX_BYTES = 8 * 1024;

/**
 * The page's first load after F15, gzipped by Node's zlib at its default
 * level: the script and the stylesheet that F15's last slice built, 160,222
 * and 143,563 bytes. F15's own limit, B5, let plugins' host modules and the
 * code that loads installed plugins add at most 20 KB to the 283,727 bytes
 * before it (main at 1e733b6); F15 ended 20,058 bytes over, inside it.
 *
 * Every bundled plugin's shared part, and its web part but for the
 * components, load on every page, so a new bundled type grows the first load
 * too. F16 (short answers) moved the baseline here, by a recorded decision
 * on 29 Dec 2026, and B6 lets it add at most FIRST_LOAD_GROWTH_MAX_BYTES.
 * Change either only by a recorded decision.
 */
const FIRST_LOAD_AFTER_F15_GZIPPED_BYTES = 303_785;

/** B6: what F16's bundled short answer plugin may add to the first load. */
const FIRST_LOAD_GROWTH_MAX_BYTES = 3 * 1024;

let outDir: string;
let built: { status: number | null; output: string };

/** The environment the build runs in: the shell's, without what marks a test run, so it builds for production. */
function buildEnvironment(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	for (const name of Object.keys(env)) {
		if (name === "NODE_ENV" || name === "TEST" || name.startsWith("VITEST")) {
			delete env[name];
		}
	}
	return env;
}

beforeAll(() => {
	outDir = mkdtempSync(join(tmpdir(), "engageed-web-build-"));
	const run = spawnSync(process.execPath, [viteBin, "build", "--outDir", outDir, "--emptyOutDir", "--logLevel", "error"], {
		cwd: webRoot,
		env: buildEnvironment(),
		encoding: "utf8",
	});
	built = { status: run.status, output: `${run.stdout}${run.stderr}` };
}, 300_000);

afterAll(() => {
	if (outDir !== undefined) {
		rmSync(outDir, { recursive: true, force: true });
	}
});

function builtFile(path: string): string {
	return join(outDir, ...path.split("/").filter((segment) => segment !== ""));
}

function builtIndex(): string {
	return readFileSync(builtFile("index.html"), "utf8");
}

/** The value of an attribute in the text of one tag, or undefined. */
function attributeOf(tag: string, name: string): string | undefined {
	const opening = ` ${name}="`;
	const at = tag.indexOf(opening);
	if (at === -1) {
		return undefined;
	}
	const start = at + opening.length;
	return tag.slice(start, tag.indexOf('"', start));
}

/** The site paths a built script imports statically, leaving out the `import()`s that load later. */
function staticImportsOf(sitePath: string): string[] {
	const code = readFileSync(builtFile(sitePath), "utf8");
	return ts
		.preProcessFile(code, true, false)
		.importedFiles.map((imported) => new URL(imported.fileName, `https://engageed.invalid${sitePath}`).pathname);
}

/**
 * What a browser fetches for the page before anything else, by site path:
 * its module script and everything that imports statically, the scripts it
 * preloads, and its stylesheets. Fonts are left out, as F15 changes none.
 */
function firstLoad(): string[] {
	const tags = builtIndex().split("<").slice(1).map((text) => text.slice(0, text.indexOf(">")));
	const paths = new Set<string>();
	for (const tag of tags) {
		const source = attributeOf(tag, "src");
		if (tag.startsWith("script") && attributeOf(tag, "type") === "module" && source !== undefined) {
			paths.add(source);
		}
		const linked = attributeOf(tag, "href");
		const rel = attributeOf(tag, "rel");
		if (tag.startsWith("link") && linked !== undefined && (rel === "stylesheet" || rel === "modulepreload")) {
			paths.add(linked);
		}
	}
	const waiting = [...paths].filter((path) => path.endsWith(".js"));
	for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
		for (const imported of staticImportsOf(next)) {
			if (!paths.has(imported)) {
				paths.add(imported);
				waiting.push(imported);
			}
		}
	}
	return [...paths];
}

/** The paths the built page's import map names, by specifier. */
function targets(): Record<string, string> {
	const [map] = importMapsOf(builtIndex());
	expect(map, "the built page has an import map").toBeDefined();
	return importMapTargets(map ?? "{}");
}

/** The site paths a built file imports or re-exports from, resolved against its own path. */
function importsOf(sitePath: string): string[] {
	const code = readFileSync(builtFile(sitePath), "utf8");
	return ts
		.preProcessFile(code, true, true)
		.importedFiles.map((imported) => imported.fileName)
		.map((specifier) => new URL(specifier, `https://engageed.invalid${sitePath}`).pathname);
}

describe("the web build's host modules", () => {
	it("builds", () => {
		expect(built.status, built.output).toBe(0);
	});

	it("keeps the page's import map as it is written, ahead of every script and preload, so the policy's hash holds", () => {
		const html = builtIndex();
		const source = readFileSync(resolve(webRoot, "index.html"), "utf8");
		expect(importMapsOf(html)).toEqual(importMapsOf(source));
		expect(importMapsOf(html)).toHaveLength(1);

		const position = importMapPosition(html);
		for (const later of ['<script type="module"', 'rel="modulepreload"']) {
			if (html.includes(later)) {
				expect(position, later).toBeLessThan(html.indexOf(later));
			}
		}
	});

	it(`emits under /${HOST_FOLDER}/ a file for each module the import map names, under the name it gives, and one stylesheet`, () => {
		const named = Object.values(targets());
		expect(named.length).toBeGreaterThan(0);
		for (const path of named) {
			expect(existsSync(builtFile(path)), path).toBe(true);
		}

		const emitted = existsSync(builtFile(HOST_FOLDER)) ? readdirSync(builtFile(HOST_FOLDER)) : [];
		const stylesheets = emitted.filter((name) => name.endsWith(".css"));
		expect(stylesheets).toHaveLength(1);
		expect(emitted.filter((name) => !name.endsWith(".css")).sort()).toEqual(
			named.map((path) => path.slice(`/${HOST_FOLDER}/`.length)).sort(),
		);
	});

	it("makes each of them a small file that takes the app's own copy from its build output", () => {
		const named = Object.entries(targets());
		expect(named.length).toBeGreaterThan(0);
		for (const [specifier, path] of named) {
			expect(existsSync(builtFile(path)), path).toBe(true);
			expect(statSync(builtFile(path)).size, `${specifier}: ${path}`).toBeLessThanOrEqual(HOST_FILE_MAX_BYTES);
			const imported = importsOf(path);
			expect(imported.length, `${specifier} imports the app's copy`).toBeGreaterThan(0);
			for (const sitePath of imported) {
				expect(sitePath.startsWith("/assets/"), `${specifier} imports ${sitePath}`).toBe(true);
				expect(existsSync(builtFile(sitePath)), `${specifier} imports ${sitePath}`).toBe(true);
			}
		}
	});

	it("gives a plugin a Vuetify component the app itself does not use", () => {
		const path = targets()["vuetify/components/VSlider"];
		expect(path, "the import map names VSlider").toBeDefined();
		const reached = importsOf(path ?? "").map((sitePath) => readFileSync(builtFile(sitePath), "utf8"));
		expect(reached.some((code) => code.includes("VSlider"))).toBe(true);
	});

	it("puts the styles of Vuetify's components in the stylesheet, those the app does not use too", () => {
		const emitted = existsSync(builtFile(HOST_FOLDER)) ? readdirSync(builtFile(HOST_FOLDER)) : [];
		const [stylesheet] = emitted.filter((name) => name.endsWith(".css"));
		expect(stylesheet, "a stylesheet").toBeDefined();
		const css = readFileSync(builtFile(`${HOST_FOLDER}/${stylesheet}`), "utf8");
		for (const selector of [".v-slider", ".v-rating", ".v-btn", ".v-text-field"]) {
			expect(css, selector).toContain(selector);
		}
	});

	it(`loads nothing from /${HOST_FOLDER}/ with the page: only the import map names its files`, () => {
		const html = builtIndex();
		expect(importMapsOf(html)).toHaveLength(1);
		expect(withoutImportMaps(html)).not.toContain(`/${HOST_FOLDER}/`);
	});
});

describe("the page's first load with nothing installed (B5, then B6)", () => {
	it(`grows by at most ${FIRST_LOAD_GROWTH_MAX_BYTES / 1024} KB gzipped over the first load after F15`, () => {
		const loaded = firstLoad();
		expect(loaded.length).toBeGreaterThan(0);
		expect(loaded.filter((path) => path.startsWith(`/${HOST_FOLDER}/`)), "nothing from /plugin-host/").toEqual([]);

		const sizes = loaded.map((path) => [path, gzipSync(readFileSync(builtFile(path))).length] as const);
		const total = sizes.reduce((sum, [, size]) => sum + size, 0);
		expect(total, `the first load gzipped: ${JSON.stringify(sizes)}`).toBeLessThanOrEqual(FIRST_LOAD_AFTER_F15_GZIPPED_BYTES + FIRST_LOAD_GROWTH_MAX_BYTES);
	});
});
