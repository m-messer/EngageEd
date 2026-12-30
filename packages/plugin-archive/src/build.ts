import { existsSync, mkdirSync, realpathSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { pluginManifestSchema, SERVER_HOST_MODULES, WEB_HOST_MODULES, type PluginManifest } from "@engageed/plugin-sdk";
import type { Plugin, PluginOption, Rollup } from "vite";
import { isArchiveFileName, MANIFEST_FILE, type ArchiveFiles } from "./archive-files.js";
import { printable } from "./text.js";

/*
 * The package's build entry (ADR-016), apart from the main one because it
 * needs Vite, which the API and the worker must not load or install.
 */

/** Where a plugin to build is. */
export interface BuildPluginOptions {
	/** The plugin's folder, which holds `src/server.ts` and `src/web.ts`. */
	root: string;
}

/** A plugin cannot be built. The message is one sentence on one line, for the plugin's author. */
export class PluginBuildError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PluginBuildError";
	}
}

type Side = "server" | "web";

const ENTRY_FILES: Record<Side, string> = { server: "src/server.ts", web: "src/web.ts" };
const OUTPUT_FILES: Record<Side, string> = { server: "server.mjs", web: "web.mjs" };
const STYLES_FILE = "web.css";

/** What the host gives each side, and the packages those modules belong to, of which nothing else may be imported. */
const HOST_MODULES: Record<Side, readonly string[]> = { server: SERVER_HOST_MODULES, web: WEB_HOST_MODULES };
const HOST_PACKAGES: readonly string[] = ["vue", "vuetify", "@engageed/plugin-sdk"];

/** The packages a built entry is loaded with, to read its plugin, found from the plugin's folder when it has them. */
const LOADED_PACKAGES: readonly string[] = ["@engageed/plugin-sdk", "vue", "vuetify"];

const CHUNK_STEM_MAX_LENGTH = 60;
const CHUNK_STEM_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-.";

/** Builds run one at a time, since each sets `NODE_ENV` for the whole process while it runs. */
let buildsBefore: Promise<unknown> = Promise.resolve();

/**
 * Bundles a plugin's folder and gives its archive's files, without
 * `SIGNATURE`. Each entry gives its plugin as its default export, in the
 * source and in the bundle alike, so whatever loads an archive needs no name
 * from the plugin.
 */
export function buildPlugin(options: BuildPluginOptions): Promise<ArchiveFiles> {
	const result = buildsBefore.then(
		() => buildInProduction(options.root),
		() => buildInProduction(options.root),
	);
	buildsBefore = result.catch(() => undefined);
	return result;
}

/**
 * Vue's compiler writes absolute paths into its output unless it is told it
 * is in production, and Vite reads that from the environment. The variable
 * is put back when the build ends, whether it worked or not.
 */
async function buildInProduction(root: string): Promise<ArchiveFiles> {
	const before = process.env.NODE_ENV;
	process.env.NODE_ENV = "production";
	try {
		return await buildFolder(root);
	} finally {
		if (before === undefined) {
			delete process.env.NODE_ENV;
		} else {
			process.env.NODE_ENV = before;
		}
	}
}

async function buildFolder(root: string): Promise<ArchiveFiles> {
	for (const side of ["server", "web"] as const) {
		if (!existsSync(join(root, ENTRY_FILES[side]))) {
			throw new PluginBuildError(`The plugin has no ${ENTRY_FILES[side]}.`);
		}
	}
	const server = await bundle("server", root);
	const web = await bundle("web", root);
	const files = new Map<string, Uint8Array>([...server, ...web]);
	for (const name of files.keys()) {
		if (!isArchiveFileName(name)) {
			throw new PluginBuildError(`The build made ${printable(name)}, which a plugin's archive may not hold.`);
		}
	}
	const manifest = await readManifests(root, files);
	files.set(MANIFEST_FILE, new TextEncoder().encode(JSON.stringify(manifest)));
	return files;
}

/** Whether an import names a file of the plugin's, or something a plugin of Vite's own makes up, rather than a package. */
function isOwnModule(specifier: string): boolean {
	return specifier.startsWith(".") || specifier.startsWith("\0") || specifier.startsWith("virtual:") || isAbsolute(specifier);
}

/** The package a bare import is from: the first part of its name, or the first two when it is scoped. */
function packageOf(specifier: string): string {
	const parts = specifier.split("/");
	return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/**
 * Leaves out the modules the host gives and refuses every other import that
 * is not a package the plugin can bundle: Node's own modules, the rest of a
 * host package and what cannot be found. A refusal's sentence is kept apart,
 * since Vite rewrites the message of what a plugin throws, naming the plugin
 * and, when it thinks colour is wanted, colouring it.
 */
function importCheck(side: Side, root: string, refusals: string[]): Plugin {
	const refuse = (specifier: string, importer: string, why: string): never => {
		const file = relative(root, importer.split("?")[0]).split(sep).join("/");
		const sentence = `${printable(file)} imports "${printable(specifier)}", ${why}.`;
		refusals.push(sentence);
		throw new PluginBuildError(sentence);
	};
	return {
		name: "engageed-plugin-imports",
		enforce: "pre",
		async resolveId(specifier, importer, resolveOptions) {
			if (importer === undefined || isOwnModule(specifier)) {
				return null;
			}
			if (HOST_MODULES[side].includes(specifier)) {
				return { id: specifier, external: true };
			}
			if (isBuiltin(specifier)) {
				return refuse(specifier, importer, `which the host does not give a plugin's ${side} code`);
			}
			if (HOST_PACKAGES.includes(packageOf(specifier))) {
				return refuse(specifier, importer, `which is part of a package the host gives only in parts and a plugin's ${side} code may not use`);
			}
			const resolved = await this.resolve(specifier, importer, { ...resolveOptions, skipSelf: true });
			return resolved ?? refuse(specifier, importer, "which is not a package the plugin has installed");
		},
	};
}

/** A chunk's file name from the name its first module gave it, cut and kept to the characters an archive allows. */
function chunkFileName(name: string): string {
	const stem = [...name.slice(0, CHUNK_STEM_MAX_LENGTH)].map((character) => (CHUNK_STEM_CHARACTERS.includes(character) ? character : "-")).join("");
	const first = stem.charAt(0);
	const safeStem = first === "-" || first === "." || first === "" ? `chunk${stem}` : stem;
	return `${safeStem}-[hash].mjs`;
}

/** Bundles one side of the plugin, to files by name. */
async function bundle(side: Side, root: string): Promise<Map<string, Uint8Array>> {
	const { build } = await import("vite");
	const refusals: string[] = [];
	const plugins: PluginOption[] = [importCheck(side, root, refusals)];
	if (side === "web") {
		plugins.push(...(await componentPlugins()));
	}
	let output: Rollup.RollupOutput | Rollup.RollupOutput[];
	try {
		output = (await build({
			root,
			configFile: false,
			envFile: false,
			logLevel: "silent",
			mode: "production",
			publicDir: false,
			plugins,
			// A browser has no process, so the check on the environment that libraries make is settled here.
			define: side === "web" ? { "process.env.NODE_ENV": '"production"' } : {},
			css: { postcss: {} },
			build: {
				write: false,
				target: "es2022",
				cssCodeSplit: false,
				reportCompressedSize: false,
				// Everything but the styles is code, so an image or a font a component imports goes inside it.
				assetsInlineLimit: Number.MAX_SAFE_INTEGER,
				lib: { entry: ENTRY_FILES[side], formats: ["es"], fileName: () => OUTPUT_FILES[side] },
				rollupOptions: {
					output: {
						inlineDynamicImports: side === "server",
						chunkFileNames: (chunk) => chunkFileName(chunk.name),
					},
				},
			},
		})) as Rollup.RollupOutput | Rollup.RollupOutput[];
	} catch (error) {
		const [firstRefusal] = refusals;
		// A new error with the sentence as written, never the one Vite rewrote.
		throw firstRefusal === undefined ? describeFailure(error, root) : new PluginBuildError(firstRefusal);
	}
	return filesOf(output);
}

/** The plugins that compile a folder's components, which a plugin's author has Vue and Vuetify for. */
async function componentPlugins(): Promise<PluginOption[]> {
	try {
		const [{ default: vue }, { default: vuetify }] = await Promise.all([import("@vitejs/plugin-vue"), import("vite-plugin-vuetify")]);
		return [vue(), vuetify()];
	} catch {
		throw new PluginBuildError("Building needs @vitejs/plugin-vue and vite-plugin-vuetify to be installed.");
	}
}

/** Gives a failed bundle's reason as one sentence, with the file when Rollup says which. */
function describeFailure(error: unknown, root: string): PluginBuildError {
	if (error instanceof PluginBuildError) {
		return error;
	}
	const { message, id } = error as { message?: string; id?: string };
	const firstLine = (message ?? "The bundler failed").split("\n")[0];
	const file = id === undefined || !id.startsWith(root) ? "" : `${relative(root, id.split("?")[0]).split(sep).join("/")}: `;
	const sentence = printable(`${file}${firstLine}`).trim();
	return new PluginBuildError(sentence.endsWith(".") ? sentence : `${sentence}.`);
}

/** The files of a bundle by name, the styles under the name an archive gives them. */
function filesOf(output: Rollup.RollupOutput | Rollup.RollupOutput[]): Map<string, Uint8Array> {
	const files = new Map<string, Uint8Array>();
	for (const item of [output].flat().flatMap((one) => one.output)) {
		if (item.type === "chunk") {
			files.set(item.fileName, new TextEncoder().encode(item.code));
		} else if (item.fileName.endsWith(".css")) {
			files.set(STYLES_FILE, typeof item.source === "string" ? new TextEncoder().encode(item.source) : item.source);
		} else {
			throw new PluginBuildError(`The build made ${printable(item.fileName)}, which is not code or styles.`);
		}
	}
	return files;
}

/**
 * Loads each built entry, from a folder of its own where only the host's
 * packages are to be found, and checks what it gives: a default export that
 * is a plugin whose manifest is valid and whose type is its id, the same on
 * both sides. Gives that manifest.
 */
async function readManifests(root: string, files: ArchiveFiles): Promise<PluginManifest> {
	const manifests: PluginManifest[] = [];
	for (const side of ["server", "web"] as const) {
		manifests.push(await manifestOf(side, root, files));
	}
	const [server, web] = manifests;
	if (JSON.stringify(server) !== JSON.stringify(web)) {
		throw new PluginBuildError("The server and web entries give different manifests.");
	}
	return server;
}

async function manifestOf(side: Side, root: string, files: ArchiveFiles): Promise<PluginManifest> {
	const entry = ENTRY_FILES[side];
	const plugin = await loadDefaultExport(side, root, files);
	if (typeof plugin !== "object" || plugin === null) {
		throw new PluginBuildError(`${entry} has no default export that is the plugin.`);
	}
	const parsed = pluginManifestSchema.safeParse((plugin as { manifest?: unknown }).manifest);
	if (!parsed.success) {
		const problems = parsed.error.issues.map(({ path, message }) => {
			const problem = printable(path.length > 0 ? `${path.join(".")}: ${message}` : message);
			return problem.endsWith(".") ? problem.slice(0, -1) : problem;
		});
		throw new PluginBuildError(`The manifest ${entry} gives is not a plugin's manifest: ${problems.join("; ")}.`);
	}
	const { type } = plugin as { type?: unknown };
	if (type !== parsed.data.id) {
		throw new PluginBuildError(`The type ${entry} gives, ${printable(String(type))}, is not the manifest's id, ${printable(parsed.data.id)}.`);
	}
	return parsed.data;
}

async function loadDefaultExport(side: Side, root: string, files: ArchiveFiles): Promise<unknown> {
	const folder = mkdtempSync(join(tmpdir(), "engageed-plugin-load-"));
	try {
		for (const [name, contents] of files) {
			writeFileSync(join(folder, name), contents);
		}
		linkHostPackages(root, folder);
		const loaded = (await import(/* @vite-ignore */ pathToFileURL(join(folder, OUTPUT_FILES[side])).href)) as { default?: unknown };
		return loaded.default;
	} catch (error) {
		const message = printable(String((error as Error).message ?? error).split("\n")[0]);
		throw new PluginBuildError(`${ENTRY_FILES[side]} fails when it is loaded: ${message}${message.endsWith(".") ? "" : "."}`);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}

/** Makes the host's packages, as the plugin's folder finds them, findable from the folder a build is loaded in. */
function linkHostPackages(root: string, folder: string): void {
	const searched = createRequire(join(root, "package.json")).resolve.paths("x") ?? [];
	for (const name of LOADED_PACKAGES) {
		// A package's own package.json may be hidden by its exports, so its folder is looked for instead.
		const packageFolder = searched.map((modules) => join(modules, name)).find((candidate) => existsSync(join(candidate, "package.json")));
		if (packageFolder === undefined) {
			continue;
		}
		const link = join(folder, "node_modules", name);
		mkdirSync(dirname(link), { recursive: true });
		symlinkSync(realpathSync(packageFolder), link);
	}
}
