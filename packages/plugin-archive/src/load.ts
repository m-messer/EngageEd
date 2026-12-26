import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isServerHostModule, isWebHostModule, pluginManifestSchema } from "@engageed/plugin-sdk";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import { init, parse, type ImportSpecifier } from "es-module-lexer";
import { inNameOrder, MANIFEST_FILE, type ArchiveFiles, type PluginArchive } from "./archive-files.js";
import { PluginArchiveError } from "./errors.js";
import type { TrustedKey } from "./keys.js";
import { signedText, verifyArchive } from "./signature.js";
import { printable } from "./text.js";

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

const SERVER_FILE = "server.mjs";
const CODE_EXTENSION = ".mjs";

/** Where the lexer's list has `import.meta`, which imports nothing. */
const IMPORT_META = -2;

/** The characters beyond ASCII that JavaScript takes for a space, a byte order mark among them. */
const SPACES_BEYOND_ASCII = [
	..."\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u202f\u205f\u3000\ufeff",
];
/** The characters beyond ASCII that end a line of JavaScript, and so a comment. */
const LINE_ENDS_BEYOND_ASCII = [..."\u2028\u2029"];

/**
 * Throws unless every file of code imports only what the host gives its side,
 * or another file of its own side. Runs none of it.
 *
 * This keeps an honest plugin to the contract. It is not a sandbox: it reads
 * import statements and expressions, so it does not see code made from text
 * while it runs, or a module reached through a global, such as Node's
 * `process.getBuiltinModule`. The lexer also guesses whether a slash starts a
 * regular expression, and code written to mislead it can hide an import. What
 * keeps hostile code out is the signature.
 */
export async function checkImports(files: ArchiveFiles): Promise<void> {
	await init;
	for (const [name, contents] of inNameOrder(files)) {
		if (!name.endsWith(CODE_EXTENSION)) {
			continue;
		}
		for (const { n: specifier, d: kind } of importsOf(name, contents)) {
			if (kind !== IMPORT_META) {
				checkImport(name, specifier, files);
			}
		}
	}
}

/** Every import, re-export and `import.meta` in a file of code. */
function importsOf(name: string, contents: Uint8Array): readonly ImportSpecifier[] {
	try {
		const [imports] = parse(withPlainSpaces(new TextDecoder("utf-8", { fatal: true }).decode(contents)));
		return imports;
	} catch {
		throw new PluginLoadError("unreadable_code", `${printable(name)} does not parse as a JavaScript module.`);
	}
}

/**
 * The code with every space and line end an ASCII one. The lexer knows no
 * others, and misses an import that follows one. No module or file a plugin
 * may import has such a character in its name, so the change allows nothing
 * new. It does refuse a line end of this kind inside a string, which a
 * bundler writes as an escape.
 */
function withPlainSpaces(code: string): string {
	let plain = code;
	for (const space of SPACES_BEYOND_ASCII) {
		plain = plain.replaceAll(space, " ");
	}
	for (const lineEnd of LINE_ENDS_BEYOND_ASCII) {
		plain = plain.replaceAll(lineEnd, "\n");
	}
	return plain;
}

/** Throws unless a file may import what it names. The name is undefined when it is not a plain string. */
function checkImport(importer: string, specifier: string | undefined, files: ArchiveFiles): void {
	const file = printable(importer);
	if (specifier === undefined) {
		throw new PluginLoadError("import_not_literal", `${file} imports a module on demand without naming it in a plain string.`);
	}
	const isServerCode = importer === SERVER_FILE;
	if (specifier.startsWith("./") || specifier.startsWith("../")) {
		const imported = specifier.slice("./".length);
		if (!specifier.startsWith("./") || !files.has(imported)) {
			throw new PluginLoadError("import_missing_file", `${file} imports "${printable(specifier)}", which the archive does not hold.`);
		}
		if (imported.endsWith(CODE_EXTENSION) && (imported === SERVER_FILE) === isServerCode) {
			return;
		}
	} else if (isServerCode ? isServerHostModule(specifier) : isWebHostModule(specifier)) {
		return;
	}
	throw new PluginLoadError(
		"import_not_allowed",
		`${file} imports "${printable(specifier)}", which a plugin's ${isServerCode ? "server" : "browser"} code may not.`,
	);
}

/**
 * Gives the plugin an archive's server code exports. The signature is
 * verified first and the imports are checked next, on every call, so no
 * caller can run code that is not a trusted publisher's. Whether the plugin
 * fits beside the others is for the registry to say.
 */
export async function loadServerPlugin(archive: PluginArchive, trustedKeys: readonly TrustedKey[]): Promise<ServerQuestionPlugin> {
	verifyArchive(archive, trustedKeys);
	await checkImports(archive.files);
	const { id } = archive.manifest;
	const address = pathToFileURL(writeServerCode(archive)).href;
	let loaded: { default?: unknown };
	try {
		loaded = (await import(/* @vite-ignore */ address)) as { default?: unknown };
	} catch {
		// What it threw is the plugin's own words, so it goes no further.
		throw new PluginLoadError("server_failed", `The server code of ${printable(id)} fails when it is loaded.`);
	}
	const manifest = manifestOf(loaded);
	if (manifest === undefined) {
		throw new PluginLoadError("not_a_plugin", `The server code of ${printable(id)} has no default export that is a plugin with a manifest.`);
	}
	if (manifest !== JSON.stringify(archive.manifest)) {
		throw new PluginLoadError("manifest_differs", `The manifest in the server code of ${printable(id)} is not the archive's ${MANIFEST_FILE}.`);
	}
	return loaded.default as ServerQuestionPlugin;
}

/**
 * The manifest of a module's default export as the archive's is read, in
 * JSON, or undefined when it has none. One that does not parse gives empty
 * text, which is no archive's. Reading a field may run the plugin's code, so
 * a field that throws counts as missing.
 */
function manifestOf(loaded: { default?: unknown }): string | undefined {
	try {
		const plugin = loaded.default as { manifest?: unknown };
		// The plugin is given from an asynchronous function, which would call its then and give what that settles with.
		if ("then" in plugin) {
			return undefined;
		}
		const { manifest } = plugin;
		if (typeof manifest !== "object" || manifest === null) {
			return undefined;
		}
		const parsed = pluginManifestSchema.safeParse(manifest);
		return parsed.success ? JSON.stringify(parsed.data) : "";
	} catch {
		return undefined;
	}
}

const FOLDER_NAME_MAX_LENGTH = 255;
const FOLDER_NAME_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-+.";

/**
 * Whether text can name a folder and nothing else. The manifest's schema
 * allows no path either, but it is written to say what an id and a version
 * are, not to guard the disk.
 */
function isFolderName(text: string): boolean {
	return (
		text !== "" &&
		!text.startsWith(".") &&
		text.length <= FOLDER_NAME_MAX_LENGTH &&
		[...text].every((character) => FOLDER_NAME_CHARACTERS.includes(character))
	);
}

/**
 * Writes an archive's server code, and nothing else of it, to this process's
 * folder and gives its path. The path holds the signed text's hash, so Node
 * runs the same files once and other files of the same version as themselves.
 * The code is moved into place whole, since another load of the same archive
 * may be reading it.
 */
function writeServerCode({ manifest, files }: PluginArchive): string {
	const names = [manifest.id, manifest.version];
	if (!names.every(isFolderName)) {
		throw new PluginArchiveError("invalid_manifest", "The archive's plugin id or version cannot name a folder.");
	}
	const hash = createHash("sha256").update(signedText(files)).digest("hex");
	const folder = join(privateFolder(), "plugins", ...names, hash);
	const file = join(folder, SERVER_FILE);
	if (!existsSync(file)) {
		mkdirSync(folder, { recursive: true });
		const unfinished = `${file}.unfinished`;
		writeFileSync(unfinished, files.get(SERVER_FILE) ?? new Uint8Array());
		renameSync(unfinished, file);
	}
	return file;
}

let privateFolderOfProcess: string | undefined;

/**
 * This process's own folder for plugins' code, made when it is first needed
 * and removed when the process exits. It is new and open to its own user
 * only, so nobody else can leave a file or a link in it.
 *
 * It holds a link to the host's own copy of the SDK, so that a plugin's
 * errors are instances of the host's classes. It also holds a package.json,
 * where Node stops looking for the package the code belongs to: one above,
 * in a temporary folder anyone may write to, could claim the SDK's name.
 */
function privateFolder(): string {
	if (privateFolderOfProcess !== undefined) {
		return privateFolderOfProcess;
	}
	const folder = mkdtempSync(join(tmpdir(), "engageed-plugins-"));
	process.once("exit", () => {
		try {
			rmSync(folder, { recursive: true, force: true });
		} catch {
			// The process is ending, and a folder left behind does no harm.
		}
	});
	writeFileSync(join(folder, "package.json"), JSON.stringify({ private: true }));
	const link = join(folder, "node_modules", "@engageed", "plugin-sdk");
	mkdirSync(dirname(link), { recursive: true });
	symlinkSync(hostSdkFolder(), link);
	privateFolderOfProcess = folder;
	return folder;
}

/** The folder of the SDK this package itself uses. Its package.json is not among its exports, so it is looked for above its main entry. */
function hostSdkFolder(): string {
	let folder = dirname(createRequire(import.meta.url).resolve("@engageed/plugin-sdk"));
	while (!existsSync(join(folder, "package.json")) && dirname(folder) !== folder) {
		folder = dirname(folder);
	}
	return folder;
}
