/*
 * The modules the web app gives an installed plugin's browser code (ADR-016).
 *
 * A plugin imports Vue, Vuetify and the SDK by name, and the page's import
 * map points each of WEB_HOST_MODULES at a file of a fixed name under
 * /plugin-host/. The build adds each module as an entry, keeping all its
 * exports, so Rollup puts what the app also uses in the chunks the app loads
 * and the rest in chunks of their own that only a plugin fetches. Each file
 * under /plugin-host/ then only re-exports its entry's chunk: a plugin gets
 * the very module the app runs, one Vue and one Vuetify, never a copy.
 *
 * Importing a component natively brings no CSS, so the CSS of every entry's
 * chunks, the components the app does not use included, goes into one
 * stylesheet, HOST_STYLESHEET, which `loadHostStyles` links when the first
 * installed plugin loads.
 */

import { posix, resolve } from "node:path";
import { WEB_HOST_MODULES } from "@engageed/plugin-sdk";
import type { Plugin, Rollup } from "vite";

/** Where the host files are served from, and the folder the build writes them to. */
export const HOST_FOLDER = "plugin-host";

/** The host stylesheet's file in HOST_FOLDER. `src/question-types/hostStyles.ts` links it by this name. */
export const HOST_STYLESHEET = "vuetify-components.css";

const ENTRY_PREFIX = "host-";

/** The file in HOST_FOLDER the import map points a host module at, named after its specifier. */
export function hostModuleFileName(specifier: string): string {
	const name = specifier.startsWith("@") ? specifier.slice(1) : specifier;
	return `${name.replaceAll("/", "-")}.js`;
}

/** The import map the page carries: each host module, by its specifier, at its file under /plugin-host/. */
export function hostImportMap(): { imports: Record<string, string> } {
	return {
		imports: Object.fromEntries(WEB_HOST_MODULES.map((specifier) => [specifier, `/${HOST_FOLDER}/${hostModuleFileName(specifier)}`])),
	};
}

/** What `firstLoadChunk` reads of the module graph Rollup gives `manualChunks`. */
interface ModuleGraph {
	getModuleInfo(id: string): { importedIds: readonly string[] } | null;
}

/**
 * A `manualChunks` that keeps every module the page imports statically in its
 * entry chunk, named `chunkName`. Without it, the host entries would split
 * the page's first load into a chunk for each set of entries sharing a
 * module. The page's graph is read once, on the first call, when Rollup has
 * the whole of it.
 */
export function firstLoadChunk(pageEntry: string, chunkName: string): (id: string, graph: ModuleGraph) => string | undefined {
	let firstLoad: Set<string> | undefined;
	return (id, graph) => {
		if (firstLoad === undefined) {
			firstLoad = new Set([pageEntry]);
			const waiting = [pageEntry];
			for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
				for (const imported of graph.getModuleInfo(next)?.importedIds ?? []) {
					if (!firstLoad.has(imported)) {
						firstLoad.add(imported);
						waiting.push(imported);
					}
				}
			}
		}
		return firstLoad.has(id) ? chunkName : undefined;
	};
}

/** The code of a host file: the entry chunk's exports, re-exported from it by a path relative to HOST_FOLDER. */
function reExport(chunk: Rollup.OutputChunk): string {
	const from = posix.relative(HOST_FOLDER, chunk.fileName);
	return `export { ${chunk.exports.join(", ")} } from "${from}";\n`;
}

/** The CSS files a chunk brings with it, its static imports' included, by file name. */
function cssOf(chunk: Rollup.OutputChunk, bundle: Rollup.OutputBundle, found: Set<string>, seen: Set<string>): void {
	if (seen.has(chunk.fileName)) {
		return;
	}
	seen.add(chunk.fileName);
	for (const css of chunk.viteMetadata?.importedCss ?? []) {
		found.add(css);
	}
	for (const imported of chunk.imports) {
		const importedChunk = bundle[imported];
		if (importedChunk?.type === "chunk") {
			cssOf(importedChunk, bundle, found, seen);
		}
	}
}

/** The web build's host modules: an entry for each, its file under /plugin-host/, and the components' stylesheet. */
export function hostModules(): Plugin {
	// Each host module's entry, by its chunk's name, as Rollup names a chunk after its key in `input`.
	const entryFor = new Map(WEB_HOST_MODULES.map((specifier) => [`${ENTRY_PREFIX}${hostModuleFileName(specifier).replace(".js", "")}`, specifier]));

	return {
		name: "engageed:host-modules",
		apply: "build",

		config(config) {
			const page = resolve(config.root ?? process.cwd(), "index.html");
			return {
				build: {
					rollupOptions: {
						input: { index: page, ...Object.fromEntries(entryFor) },
						// Keeps every export of a host module, not just those the app uses.
						preserveEntrySignatures: "exports-only",
						output: { manualChunks: firstLoadChunk(page, "index") },
					},
				},
			};
		},

		generateBundle(_options, bundle) {
			const css = new Set<string>();
			const seen = new Set<string>();
			for (const output of Object.values(bundle)) {
				const specifier = output.type === "chunk" && output.isEntry ? entryFor.get(output.name) : undefined;
				if (output.type !== "chunk" || specifier === undefined) {
					continue;
				}
				this.emitFile({ type: "asset", fileName: `${HOST_FOLDER}/${hostModuleFileName(specifier)}`, source: reExport(output) });
				cssOf(output, bundle, css, seen);
			}
			const stylesheet = [...css].map((fileName) => {
				const asset = bundle[fileName];
				if (asset?.type !== "asset") {
					return "";
				}
				return typeof asset.source === "string" ? asset.source : new TextDecoder().decode(asset.source);
			});
			this.emitFile({ type: "asset", fileName: `${HOST_FOLDER}/${HOST_STYLESHEET}`, source: stylesheet.join("\n") });
		},
	};
}
