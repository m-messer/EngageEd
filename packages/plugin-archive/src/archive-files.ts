import type { PluginManifest } from "@engageed/plugin-sdk";

/** An archive's files by name. */
export type ArchiveFiles = ReadonlyMap<string, Uint8Array>;

/** An archive as read: its shape has been checked, its signature has not. */
export interface PluginArchive {
	manifest: PluginManifest;
	/** Every file but `SIGNATURE`, by name. */
	files: ArchiveFiles;
	/** The bytes of `SIGNATURE`, which verifying parses. */
	signature: Uint8Array;
}

export const MANIFEST_FILE = "manifest.json";
export const SIGNATURE_FILE = "SIGNATURE";

/** The files every archive holds. */
export const REQUIRED_FILES: readonly string[] = [MANIFEST_FILE, "server.mjs", "web.mjs", SIGNATURE_FILE];

const OPTIONAL_FILES: readonly string[] = ["web.css"];

const CHUNK_EXTENSION = ".mjs";
const CHUNK_NAME_MAX_LENGTH = 100;
const CHUNK_NAME_FIRST_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_";
const CHUNK_NAME_CHARACTERS = `${CHUNK_NAME_FIRST_CHARACTERS}-.`;

/** Whether an archive may hold a file of this name: one of the fixed names, or a chunk of the web code. */
export function isArchiveFileName(name: string): boolean {
	return REQUIRED_FILES.includes(name) || OPTIONAL_FILES.includes(name) || isChunkName(name);
}

/**
 * Whether a name is one a bundler gives a chunk. The few characters allowed
 * also keep a path, a hidden file or a line break out of the archive, so a
 * name cannot leave its folder or forge a line of the signed text.
 */
function isChunkName(name: string): boolean {
	return (
		name.length <= CHUNK_NAME_MAX_LENGTH &&
		name.endsWith(CHUNK_EXTENSION) &&
		CHUNK_NAME_FIRST_CHARACTERS.includes(name.charAt(0)) &&
		[...name].every((character) => CHUNK_NAME_CHARACTERS.includes(character))
	);
}

/** Files in name order by code unit, the same on every machine whatever its language. */
export function inNameOrder(files: ArchiveFiles): [name: string, contents: Uint8Array][] {
	const names = [...files.keys()].sort();
	return names.map((name) => [name, files.get(name) ?? new Uint8Array()]);
}
