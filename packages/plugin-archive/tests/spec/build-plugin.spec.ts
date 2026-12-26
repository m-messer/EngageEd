import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { isArchiveFileName } from "../../src/archive-files.js";
import { buildPlugin, PluginBuildError } from "../../src/build.js";
import type { ArchiveFiles } from "../../src/index.js";
import { hasControlCharacter, textOf } from "../support/archives.js";
import { fileText, removeTemporaryFolders, webModuleNames } from "../support/built.js";
import { PLUGIN_ID, pluginFolder, serverSource, styledFiles, webSource } from "../support/plugin-folders.js";

/*
 * F15, slice build: how a plugin's folder becomes an archive's files, and
 * which folders are refused (ADR-016), on small plugins of these tests' own.
 */

afterAll(() => {
	removeTemporaryFolders();
});

/** A build's files as text, by name, so that a difference reads well. */
function asText(files: ArchiveFiles): Record<string, string> {
	return Object.fromEntries([...files].sort(([first], [second]) => (first < second ? -1 : 1)).map(([name, contents]) => [name, textOf(contents)]));
}

/** Builds a folder that must be refused, and gives the refusal's message, checked to be one line for the author. */
async function refusalOf(changes: Readonly<Record<string, string | undefined>>): Promise<string> {
	const thrown = await buildPlugin({ root: pluginFolder(changes) }).then(
		() => undefined,
		(error: unknown) => error,
	);
	expect(thrown).toBeInstanceOf(PluginBuildError);
	const { message } = thrown as PluginBuildError;
	expect(hasControlCharacter(message), message).toBe(false);
	expect(message.endsWith("."), message).toBe(true);
	return message;
}

/** Every file and link under a folder, without following links. */
function everythingIn(folder: string): string[] {
	return readdirSync(folder).flatMap((name) => {
		const path = join(folder, name);
		return lstatSync(path).isDirectory() ? everythingIn(path) : [path];
	});
}

describe("a plugin's styles", () => {
	it("from every component end up in one web.css, which no module imports", async () => {
		const files = await buildPlugin({ root: pluginFolder(styledFiles) });

		expect([...files.keys()].filter((name) => name.endsWith(".css"))).toEqual(["web.css"]);
		const css = fileText(files, "web.css");
		expect(css).toContain(".student-tick");
		expect(css).toContain(".instructor-tick");
		expect(webModuleNames(files).filter((name) => fileText(files, name).includes(".css"))).toEqual([]);
	});

	it("leave no web.css when it has none", async () => {
		const files = await buildPlugin({ root: pluginFolder() });

		expect([...files.keys()]).toEqual(expect.arrayContaining(["manifest.json", "server.mjs", "web.mjs"]));
		expect([...files.keys()].filter((name) => name.endsWith(".css"))).toEqual([]);
	});
});

describe("a plugin's chunks", () => {
	it("have names an archive may hold, whatever the plugin's own files are called", async () => {
		const longName = "a".repeat(150);
		const files = await buildPlugin({
			root: pluginFolder({
				"src/student.ts": undefined,
				"src/instructor.ts": undefined,
				"src/-réponse d'élève.ts": `export const components = { answer: {}, feedback: {} };`,
				[`src/${longName}.ts`]: `export const components = { summary: {}, editor: {}, results: {} };`,
				"src/web.ts": webSource.replace("./student.js", "./-réponse d'élève.js").replace("./instructor.js", `./${longName}.js`),
			}),
		});

		expect(webModuleNames(files).length).toBeGreaterThanOrEqual(3);
		expect([...files.keys()].filter((name) => !isArchiveFileName(name))).toEqual([]);
	});
});

describe("a plugin's browser code", () => {
	it("does not ask for Node's process, which a browser has not got", async () => {
		const files = await buildPlugin({
			root: pluginFolder({
				"src/web.ts": `${webSource}\nif (process.env.NODE_ENV !== "production") {\n\tconsole.warn("Built for development");\n}\n`,
			}),
		});

		expect(webModuleNames(files).filter((name) => fileText(files, name).includes("process.env"))).toEqual([]);
		expect(fileText(files, "web.mjs")).not.toContain("Built for development");
	});
});

describe("building", () => {
	it("gives the same files again, and from a copy of the folder elsewhere", async () => {
		const folder = pluginFolder(styledFiles);

		const first = await buildPlugin({ root: folder });
		const again = await buildPlugin({ root: folder });
		const elsewhere = await buildPlugin({ root: pluginFolder(styledFiles) });

		expect(asText(again)).toEqual(asText(first));
		expect(asText(elsewhere)).toEqual(asText(first));
	});

	it("leaves the plugin's folder as it was", async () => {
		const folder = pluginFolder(styledFiles);
		const before = everythingIn(folder);

		await buildPlugin({ root: folder });

		expect(everythingIn(folder)).toEqual(before);
	});
});

describe("a build is refused, naming the module,", () => {
	/** An import whose value is used, so that a bundler cannot drop it. */
	const using = (specifier: string) => `import * as used from "${specifier}";\nexport const kept = Object.keys(used);\n`;

	it.each([
		{ where: "server", specifier: "node:fs" },
		{ where: "server", specifier: "child_process" },
		{ where: "server", specifier: "a-package-nobody-installed" },
		{ where: "web", specifier: "node:fs" },
		{ where: "web", specifier: "child_process" },
		{ where: "web", specifier: "node:crypto" },
		{ where: "web", specifier: "a-package-nobody-installed" },
	])("when its $where code imports $specifier", async ({ where, specifier }) => {
		const source = where === "server" ? serverSource : webSource;

		expect(await refusalOf({ [`src/${where}.ts`]: `${using(specifier)}${source}` })).toContain(specifier);
	});

	it("when a module it imports does so", async () => {
		const message = await refusalOf({
			"src/files.ts": using("node:fs"),
			"src/server.ts": `export { kept } from "./files.js";\n${serverSource}`,
		});

		expect(message).toContain("node:fs");
	});

	it("when it imports one only on demand", async () => {
		const server = `${serverSource}\nexport const readLater = () => import("node:fs");\n`;
		const student = `export const components = { answer: {}, feedback: {}, later: () => import("node:fs") };`;

		expect(await refusalOf({ "src/server.ts": server })).toContain("node:fs");
		expect(await refusalOf({ "src/student.ts": student })).toContain("node:fs");
	});

	// Bundled, each would be a second copy of what the host shares, whose classes and styles would not be the app's.
	it.each([
		{ where: "web", specifier: "vuetify/components" },
		{ where: "web", specifier: "vuetify/directives" },
		{ where: "server", specifier: "@engageed/plugin-sdk/testing" },
	])("when its $where code imports $specifier, a part of a host package the host does not give", async ({ where, specifier }) => {
		const source = where === "server" ? serverSource : webSource;

		expect(await refusalOf({ [`src/${where}.ts`]: `${using(specifier)}${source}` })).toContain(specifier);
	});
});

describe("a build is refused", () => {
	it("when the server and web entries give different manifests", async () => {
		const web = webSource.replace("...sharedPlugin,", `...sharedPlugin,\n\tmanifest: { ...sharedPlugin.manifest, version: "1.0.1" },`);

		expect(await refusalOf({ "src/web.ts": web })).toContain("manifest");
	});

	it.each([
		{ where: "server", source: serverSource },
		{ where: "web", source: webSource },
	])("when the type its $where entry gives is not its id", async ({ where, source }) => {
		const changed = source.replace("...sharedPlugin,", `...sharedPlugin,\n\ttype: "org.example.other",`);

		const message = await refusalOf({ [`src/${where}.ts`]: changed });

		expect(message).toContain("org.example.other");
		expect(message).toContain(PLUGIN_ID);
	});

	it("when its manifest is not one, naming the field", async () => {
		expect(await refusalOf({ "src/manifest.ts": `export const manifest = { id: "${PLUGIN_ID}", name: "Tick" };` })).toContain("publisher");
	});

	it.each(["src/server.ts", "src/web.ts"])("when there is no %s", async (entry) => {
		expect(await refusalOf({ [entry]: undefined })).toContain(entry);
	});

	it.each([
		{ entry: "src/server.ts", source: serverSource },
		{ entry: "src/web.ts", source: webSource },
	])("when $entry has no default export", async ({ entry, source }) => {
		const message = await refusalOf({ [entry]: source.replace("export default ", "export const plugin = ") });

		expect(message).toContain(entry);
		expect(message).toContain("default export");
	});

	it("when a file does not parse, naming the file", async () => {
		expect(await refusalOf({ "src/shared.ts": "export const = ;" })).toContain("src/shared.ts");
	});
});
