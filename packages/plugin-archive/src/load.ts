import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import type { ArchiveFiles, PluginArchive } from "./archive-files.js";
import type { TrustedKey } from "./keys.js";

/*
 * The package's load entry (ADR-016): turns an archive into the plugin the
 * API and the worker run. It is here, in an ES module both already install,
 * because they compile to CommonJS, where an import of the archive's code
 * would become a require, which refuses a module that awaits at its top
 * level. It is apart from the main entry, which only reads and writes
 * archives, and never reaches the build entry or its tools.
 */

/** Why an archive that is signed and whole cannot be run, one code for each thing its publisher would fix differently. */
export type PluginLoadErrorCode =
	/** A file of code does not parse as a JavaScript module. */
	| "unreadable_code"
	/** A file imports something the host does not give its side of the plugin, the other side's code included. */
	| "import_not_allowed"
	/** An import on demand names its module by anything but a plain string, so it cannot be checked. */
	| "import_not_literal"
	/** A file imports another that the archive does not hold. */
	| "import_missing_file"
	/** The server code throws while it is imported. */
	| "server_failed"
	/** The server code has no default export that is a plugin with a manifest. */
	| "not_a_plugin"
	/** The server code's manifest is not the archive's `manifest.json`. */
	| "manifest_differs";

/**
 * A plugin's code cannot be run. The message is one sentence for the
 * operator. It names files and modules, made safe to print, and never repeats
 * what the plugin's own code threw.
 */
export class PluginLoadError extends Error {
	readonly code: PluginLoadErrorCode;

	constructor(code: PluginLoadErrorCode, message: string) {
		super(message);
		this.name = "PluginLoadError";
		this.code = code;
	}
}

/** Throws unless every file of code imports only what the host gives its side, or another file of its own side. Runs none of it. */
export async function checkImports(_files: ArchiveFiles): Promise<void> {
	throw new Error("Checking a plugin's imports is not implemented yet.");
}

/**
 * Gives the plugin an archive's server code exports. The signature is
 * verified first and the imports are checked next, on every call, so no
 * caller can run code that is not a trusted publisher's. Whether the plugin
 * fits beside the others is for the registry to say.
 */
export async function loadServerPlugin(_archive: PluginArchive, _trustedKeys: readonly TrustedKey[]): Promise<ServerQuestionPlugin> {
	throw new Error("Loading a plugin is not implemented yet.");
}
