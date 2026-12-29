import { describe, expect, it } from "vitest";
import { checkImports, PluginLoadError, type PluginLoadErrorCode } from "../../src/load.js";
import { hasControlCharacter } from "../support/archives.js";
import { pluginFiles, serverSource } from "../support/load-host.js";

/*
 * F15, slice store: what an archive's code may import (ADR-016), read from
 * the code without running it. The build refuses the same, but an archive
 * need not come from our build, and nothing later stops a browser's code.
 */

/** Checks that the files are refused for the reason, and gives the message. */
async function importRefusal(files: ReadonlyMap<string, Uint8Array>, code: PluginLoadErrorCode): Promise<string> {
	let thrown: unknown;
	try {
		await checkImports(files);
	} catch (error) {
		thrown = error;
	}
	expect(thrown).toBeInstanceOf(PluginLoadError);
	const refused = thrown as PluginLoadError;
	expect(refused.code).toBe(code);
	expect(refused.message.endsWith("."), refused.message).toBe(true);
	expect(hasControlCharacter(refused.message)).toBe(false);
	return refused.message;
}

/** A module that imports one thing, in the way given. */
const WAYS_TO_IMPORT: [way: string, codeFor: (specifier: string) => string][] = [
	["for its effects", (specifier) => `import "${specifier}";`],
	["by name", (specifier) => `import { thing } from "${specifier}"; export default thing;`],
	["to export it again", (specifier) => `export * from "${specifier}";`],
	["on demand", (specifier) => `export const load = () => import("${specifier}");`],
];

describe("checkImports: what it allows", () => {
	it("allows the host's modules on each side, imported at once or on demand", async () => {
		const files = pluginFiles({
			server: `import { randomUUID } from "node:crypto";
import { defineQuestionPlugin } from "@engageed/plugin-sdk";
import { defineServerPlugin } from "@engageed/plugin-sdk/server";
export const maths = () => import("@engageed/plugin-sdk/maths");
export default [randomUUID, defineQuestionPlugin, defineServerPlugin];`,
			web: `import { h } from "vue";
import { useTheme } from "vuetify";
import { VSlider } from "vuetify/components/VSlider";
import { defineWebPlugin } from "@engageed/plugin-sdk/web";
export const maths = () => import("@engageed/plugin-sdk/maths");
export default [h, useTheme, VSlider, defineWebPlugin];`,
		});

		await expect(checkImports(files)).resolves.toBeUndefined();
	});

	it("allows browser code to import the archive's other browser files", async () => {
		const files = pluginFiles({
			web: 'import { shared } from "./shared-A1.mjs";\nexport const student = () => import("./Student-B2.mjs");\nexport default shared;',
			chunks: {
				"shared-A1.mjs": "export const shared = 1;",
				"Student-B2.mjs": 'import { shared } from "./shared-A1.mjs";\nexport default shared;',
			},
		});

		await expect(checkImports(files)).resolves.toBeUndefined();
	});

	it("does not mistake import.meta, a string or a comment for an import", async () => {
		const files = pluginFiles({
			server: `// import "node:fs";
export const where = import.meta.url;
export const text = "import('node:fs')";
export default text;`,
		});

		await expect(checkImports(files)).resolves.toBeUndefined();
	});
});

describe("checkImports: modules the host does not give", () => {
	describe.each(WAYS_TO_IMPORT)("imported %s", (_way, codeFor) => {
		it.each([
			"node:fs",
			"fs",
			"zod",
			"vue",
			"@engageed/plugin-sdk/web",
			"@engageed/plugin-sdk/testing",
			"@engageed/db",
			"/etc/hosts.mjs",
			"file:///etc/hosts.mjs",
			"https://example.org/code.mjs",
			"data:text/javascript,export default 1",
		])("refuses %s in server.mjs", async (specifier) => {
			const message = await importRefusal(pluginFiles({ server: codeFor(specifier) }), "import_not_allowed");

			expect(message).toContain("server.mjs");
			expect(message).toContain(specifier);
		});

		it.each([
			"zod",
			"node:crypto",
			"@engageed/plugin-sdk/server",
			"@engageed/plugin-sdk/testing",
			"vuetify/components",
			"vuetify/styles",
			"https://example.org/code.mjs",
			"data:text/javascript,export default 1",
		])("refuses %s in web.mjs", async (specifier) => {
			const message = await importRefusal(pluginFiles({ web: codeFor(specifier) }), "import_not_allowed");

			expect(message).toContain("web.mjs");
			expect(message).toContain(specifier);
		});

		it("refuses one in a chunk that nothing imports, naming the chunk", async () => {
			const message = await importRefusal(pluginFiles({ chunks: { "Unused-C3.mjs": codeFor("node:fs") } }), "import_not_allowed");

			expect(message).toContain("Unused-C3.mjs");
			expect(message).toContain("node:fs");
		});
	});

	it("makes a specifier safe to print", async () => {
		await importRefusal(pluginFiles({ server: 'import "\u001b[2J";' }), "import_not_allowed");
	});
});

describe("checkImports: imports between files", () => {
	it.each([
		["at once", 'import "./missing-D4.mjs";'],
		["on demand", 'export const load = () => import("./missing-D4.mjs");'],
	])("refuses a file the archive does not hold, imported %s", async (_when, code) => {
		const message = await importRefusal(pluginFiles({ web: code }), "import_missing_file");

		expect(message).toContain("web.mjs");
		expect(message).toContain("missing-D4.mjs");
	});

	it("refuses a path that leaves the archive's folder", async () => {
		await importRefusal(pluginFiles({ web: 'import "../web.mjs";' }), "import_missing_file");
	});

	// Each side is held to its own list, so reaching the other's code would get round it.
	it("refuses server code in the browser, and browser code on the server", async () => {
		await importRefusal(pluginFiles({ web: 'import "./server.mjs";' }), "import_not_allowed");
		await importRefusal(pluginFiles({ server: 'import "./web.mjs";' }), "import_not_allowed");
	});
});

describe("checkImports: imports it cannot read", () => {
	it.each([
		["a variable", 'const name = "node:fs";\nexport const load = () => import(name);'],
		["a sum", 'export const load = () => import("node:" + "fs");'],
		["a template with a value in it", 'const name = "fs";\nexport const load = () => import(`node:${name}`);'],
	])("refuses an import on demand of %s, on either side", async (_what, code) => {
		expect(await importRefusal(pluginFiles({ server: code }), "import_not_literal")).toContain("server.mjs");
		expect(await importRefusal(pluginFiles({ web: code }), "import_not_literal")).toContain("web.mjs");
	});

	it("refuses code that does not parse, on either side", async () => {
		expect(await importRefusal(pluginFiles({ server: 'import { from "vue' }), "unreadable_code")).toContain("server.mjs");
		expect(await importRefusal(pluginFiles({ web: 'import { from "vue' }), "unreadable_code")).toContain("web.mjs");
	});
});

describe("checkImports", () => {
	it("runs none of the code", async () => {
		const label = "checked, not run";

		await expect(checkImports(pluginFiles({ server: serverSource({ label }) }))).resolves.toBeUndefined();

		expect((globalThis as { engageedTestRuns?: unknown }).engageedTestRuns).toBeUndefined();
	});
});
