import { describe, expect, it } from "vitest";
import { checkImports } from "../../src/load.js";
import { pluginFiles } from "../support/load-host.js";

/*
 * Forms of import that JavaScript runs and a reader of the code could miss,
 * or that name a file in a way Node or a browser would read differently.
 */

describe("checkImports: imports in disguise", () => {
	it.each([
		["a second byte order mark", '﻿﻿import "node:fs";'],
		["a no-break space", ' import "node:fs";'],
		["an ideographic space", '　import "node:fs";'],
		["a line separator", ' import "node:fs";'],
		["a comment that a line separator ends", '// words import "node:fs";'],
		["a comment that a paragraph separator ends", '// words import "node:fs";'],
		["a first line that a line separator ends", '#! words import "node:fs";'],
	])("finds one after %s", async (_what, code) => {
		await expect(checkImports(pluginFiles({ web: code }))).rejects.toMatchObject({ code: "import_not_allowed" });
	});

	it.each([
		["a source phase import", 'import source thing from "node:fs";'],
		["a source phase import on demand", 'import.source("node:fs");'],
		["a deferred import", 'import defer * as thing from "node:fs";'],
		["a deferred import on demand", 'import.defer("node:fs");'],
		["an import with attributes", 'import thing from "node:fs" with { type: "json" };'],
		["an import inside another's options", 'import("vue", await import("node:fs"));'],
		["an escaped name", 'import "\\u006eode:fs";'],
	])("reads %s", async (_what, code) => {
		await expect(checkImports(pluginFiles({ web: code }))).rejects.toMatchObject({ code: "import_not_allowed" });
	});

	it.each(["./server.mjs?again", "./%73erver.mjs", "././server.mjs", "./chunk/../server.mjs"])(
		"takes a file's name only as the archive writes it, not %s",
		async (specifier) => {
			await expect(checkImports(pluginFiles({ web: `import "${specifier}";` }))).rejects.toMatchObject({ code: "import_missing_file" });
		},
	);

	it("refuses a file of the archive that is not code", async () => {
		const code = 'import manifest from "./manifest.json" with { type: "json" };';

		await expect(checkImports(pluginFiles({ web: code }))).rejects.toMatchObject({ code: "import_not_allowed" });
	});

	it("refuses code that is not UTF-8, which it could read differently from what runs it", async () => {
		const files = pluginFiles().set("web.mjs", new Uint8Array([0x2f, 0x2f, 0xff]));

		await expect(checkImports(files)).rejects.toMatchObject({ code: "unreadable_code" });
	});

	it("refuses code nested too deeply to read", async () => {
		const code = `${"(".repeat(100_000)}1${")".repeat(100_000)}`;

		await expect(checkImports(pluginFiles({ web: code }))).rejects.toMatchObject({ code: "unreadable_code" });
	});
});
