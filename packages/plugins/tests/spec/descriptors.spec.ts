import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { BundledWebPlugin } from "@engageed/plugin-sdk/web";

/*
 * F18a, slice plugins (criteria 1, 6 and 7): each bundled plugin has a
 * descriptor, its type and its label as plain constants in a file that
 * imports nothing, exported as ./descriptor. The web app's first load holds
 * only the descriptors: @engageed/plugins/web names each plugin's web part
 * through a dynamic import() and its descriptor through a static import.
 *
 * Modules are looked up at run time, so that before the descriptors exist each
 * test fails on what it checks instead of the file failing to load.
 */

const repositoryRoot = resolve(import.meta.dirname, "../../../..");
const pluginsFolder = join(repositoryRoot, "plugins");

interface PluginFolder {
	folder: string;
	packageName: string;
	exportsMap: Record<string, unknown>;
}

const pluginFolders: PluginFolder[] = readdirSync(pluginsFolder, { withFileTypes: true })
	.filter((entry) => entry.isDirectory())
	.map((entry) => {
		const manifest = JSON.parse(readFileSync(join(pluginsFolder, entry.name, "package.json"), "utf8")) as {
			name: string;
			exports: Record<string, unknown>;
		};
		return { folder: entry.name, packageName: manifest.name, exportsMap: manifest.exports };
	});

async function webEntries(): Promise<readonly BundledWebPlugin[]> {
	const entry = "../../src/web.js";
	const loaded = (await import(/* @vite-ignore */ entry)) as { WEB_PLUGINS: readonly BundledWebPlugin[] };
	return loaded.WEB_PLUGINS;
}

/** The source text of a file with its lines trimmed, or an empty list when it does not exist. */
function sourceLines(path: string): string[] {
	try {
		return readFileSync(path, "utf8").split("\n").map((line) => line.trim());
	} catch {
		return [];
	}
}

function isCommentLine(line: string): boolean {
	return line.startsWith("//") || line.startsWith("/*") || line.startsWith("*");
}

/** Whether a line of code brings in another module: an import, an export-from, or a dynamic import. */
function reachesAnotherModule(line: string): boolean {
	if (isCommentLine(line)) {
		return false;
	}
	return (
		line.startsWith("import ") ||
		line.startsWith("import{") ||
		line.startsWith("import(") ||
		line.includes("import(") ||
		line.includes(' from "') ||
		line.includes(" from '") ||
		line.includes("require(")
	);
}

describe("the bundled plugins' descriptors (F18a)", () => {
	it("finds the bundled plugins, the four there are on 30 Dec 2026 among them", () => {
		expect(pluginFolders.map((plugin) => plugin.folder)).toEqual(expect.arrayContaining(["maths-expression", "mcq", "short-answer", "stack"]));
	});

	it("finds the Q&A slot's plugin in plugins/qa as @engageed/plugin-qa (F18)", () => {
		expect(pluginFolders).toContainEqual(expect.objectContaining({ folder: "qa", packageName: "@engageed/plugin-qa" }));
	});

	for (const plugin of pluginFolders) {
		describe(plugin.packageName, () => {
			it("exports ./descriptor from its package.json", () => {
				expect(plugin.exportsMap["./descriptor"]).toEqual({
					types: "./dist/descriptor.d.ts",
					default: "./dist/descriptor.js",
				});
			});

			it("exports a descriptor of its type and label that is its WEB_PLUGINS entry's descriptor", async () => {
				const specifier = `${plugin.packageName}/descriptor`;
				const module = (await import(/* @vite-ignore */ specifier).catch(() => {
					throw new Error(`${specifier} cannot be imported yet`);
				})) as Record<string, unknown>;
				const descriptors = Object.values(module).filter(
					(value): value is { type: string; label: string } =>
						typeof value === "object" && value !== null && typeof (value as { label?: unknown }).label === "string" && typeof (value as { type?: unknown }).type === "string",
				);
				expect(descriptors, `${specifier} exports one descriptor`).toHaveLength(1);

				const [descriptor] = descriptors;
				const listed = (await webEntries()).filter((entry) => entry.descriptor.type === descriptor.type);
				expect(listed, `WEB_PLUGINS has one entry of the type ${descriptor.type}`).toHaveLength(1);
				expect(listed[0].descriptor).toEqual(descriptor);
			});

			it("has a src/descriptor.ts with no import and no export-from statement", () => {
				const lines = sourceLines(join(pluginsFolder, plugin.folder, "src", "descriptor.ts"));
				expect(lines.length, `plugins/${plugin.folder}/src/descriptor.ts exists`).toBeGreaterThan(0);
				const reaching = lines.filter((line) => reachesAnotherModule(line));
				expect(reaching).toEqual([]);
			});
		});
	}
});

describe("@engageed/plugins/web's source (F18a)", () => {
	const lines = sourceLines(join(repositoryRoot, "packages", "plugins", "src", "web.ts"));

	for (const plugin of pluginFolders) {
		it(`imports ${plugin.packageName}/web only dynamically and its ./descriptor statically`, () => {
			const webSpecifiers = [`"${plugin.packageName}/web"`, `'${plugin.packageName}/web'`];
			const descriptorSpecifiers = [`"${plugin.packageName}/descriptor"`, `'${plugin.packageName}/descriptor'`];
			const code = lines.filter((line) => !isCommentLine(line));

			const staticWebImports = code.filter(
				(line) => (line.startsWith("import") || line.startsWith("}") || line.startsWith("export")) && !line.includes("import(") && webSpecifiers.some((specifier) => line.includes(specifier)),
			);
			expect(staticWebImports, "no static import or re-export of the web part").toEqual([]);

			const dynamicWebImports = code.filter((line) => webSpecifiers.some((specifier) => line.includes(`import(${specifier})`)));
			expect(dynamicWebImports.length, "a dynamic import() of the web part").toBeGreaterThan(0);

			const staticDescriptorImports = code.filter(
				(line) => (line.startsWith("import") || line.startsWith("}")) && !line.includes("import(") && descriptorSpecifiers.some((specifier) => line.includes(specifier)),
			);
			expect(staticDescriptorImports.length, "a static import of the descriptor").toBeGreaterThan(0);
		});
	}
});
