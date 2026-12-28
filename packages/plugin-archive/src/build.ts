import type { ArchiveFiles } from "./archive-files.js";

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

/**
 * Bundles a plugin's folder and gives its archive's files, without
 * `SIGNATURE`. Each entry gives its plugin as its default export, in the
 * source and in the bundle alike, so whatever loads an archive needs no name
 * from the plugin.
 */
export async function buildPlugin(options: BuildPluginOptions): Promise<ArchiveFiles> {
	throw new Error(`Building ${options.root} is not implemented yet.`);
}
