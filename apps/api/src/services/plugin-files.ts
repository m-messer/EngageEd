import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { pluginVersions, type schema } from "@engageed/db";
import { PluginArchiveError, readArchive, signedText, type TrustedKey, verifyArchive } from "@engageed/plugin-archive";
import type { ActiveVersion } from "@engageed/plugin-host";
import { pluginManifestSchema } from "@engageed/plugin-sdk";
import { PLUGIN_HASH_LENGTH, shortHash } from "./installed-plugin-list";
import { queryFailure } from "./pg-errors";

/** One file of an installed plugin's version, as the path names it. */
export type PluginFileRequest = {
	id: string;
	version: string;
	/** The short hash of the version's signed text, as `GET /api/plugins` lists it. */
	hash: string;
	/** The file's name in the archive. */
	name: string;
};

/** A file a browser may load, with the media type it is served as. */
export type PluginFile = {
	contents: Uint8Array;
	contentType: string;
};

/** The browser files of installed plugins' versions (ADR-016). */
export type PluginFileReader = {
	/** The file, or undefined when no stored version serves it to a browser. */
	file(request: PluginFileRequest): Promise<PluginFile | undefined>;
};

export type PluginFileStore = PluginFileReader & {
	/** Whether a version's archive holds a `web.css` it would serve. */
	stylesheet(version: ActiveVersion): Promise<boolean>;
};

/** Where the stored versions are read. */
export type PluginVersionRows = {
	/** The SHA-256 of a stored version's signed text, or undefined when no such version is stored. */
	signedTextSha256(id: string, version: string): Promise<string | undefined>;
	/** A version's archive, or undefined when it is no longer stored with that signed text. */
	archive(version: ActiveVersion): Promise<Uint8Array | undefined>;
};

export type PluginFileStoreOptions = {
	rows: PluginVersionRows;
	/** The keys an archive must be signed with, as for running its server code. */
	trustedKeys: readonly TrustedKey[];
	/** Takes one line, which names the plugin and version and nothing of their files. */
	log: (message: string) => void;
	/** The most bytes of files kept unpacked, across versions. */
	maxCachedBytes?: number;
};

/**
 * The most bytes of browser files a process keeps unpacked: 32 MiB. A
 * plugin's browser code goes to phones, so it is small, and this holds many
 * versions; a browser caches each file for good, so few are asked for twice.
 */
export const DEFAULT_MAX_CACHED_PLUGIN_FILE_BYTES = 32 * 1024 * 1024;

const STYLESHEET = "web.css";
const SERVER_CODE = "server.mjs";
const MODULE_EXTENSION = ".mjs";
const HEX_DIGITS = "0123456789abcdef";

const JAVASCRIPT = "text/javascript; charset=utf-8";
const CSS = "text/css; charset=utf-8";

/**
 * Whether a browser may be given an archive's file of this name: the web code
 * and its chunks, which an archive holds as `.mjs` files beside the server
 * code, and the stylesheet. The manifest, the server code and the signature
 * never are.
 */
function isBrowserFileName(name: string): boolean {
	return name === STYLESHEET || (name.endsWith(MODULE_EXTENSION) && name !== SERVER_CODE);
}

function contentTypeOf(name: string): string {
	return name === STYLESHEET ? CSS : JAVASCRIPT;
}

function isShortHash(hash: string): boolean {
	return hash.length === PLUGIN_HASH_LENGTH && [...hash].every((digit) => HEX_DIGITS.includes(digit));
}

/** Whether an id and version are ones a plugin could have, so nothing else reaches the database. */
function couldBeInstalled(id: string, version: string): boolean {
	return pluginManifestSchema.shape.id.safeParse(id).success && pluginManifestSchema.shape.version.safeParse(version).success;
}

function sizeOf(files: ReadonlyMap<string, Uint8Array>): number {
	let bytes = 0;
	for (const contents of files.values()) {
		bytes += contents.length;
	}
	return bytes;
}

/**
 * Serves installed plugins' browser files from their stored archives. Every
 * request checks that its version is still stored, so a removed plugin's
 * files stop at once, while old and disabled versions stay served. An archive
 * is verified as its server code would be before any file of it is given, and
 * is unpacked once: its browser files are kept by version and signed text,
 * which never change, the least recently used let go past the limit.
 */
export function createPluginFileStore({
	rows,
	trustedKeys,
	log,
	maxCachedBytes = DEFAULT_MAX_CACHED_PLUGIN_FILE_BYTES,
}: PluginFileStoreOptions): PluginFileStore {
	/** Unpacked browser files by version, in the order they were last used. */
	const kept = new Map<string, ReadonlyMap<string, Uint8Array>>();
	let keptBytes = 0;
	/** The reads under way, so a page asking for several files at once unpacks the archive once. */
	const reading = new Map<string, Promise<ReadonlyMap<string, Uint8Array>>>();

	function keyOf({ id, version, signedTextSha256 }: ActiveVersion): string {
		return JSON.stringify([id, version, signedTextSha256]);
	}

	function keep(key: string, files: ReadonlyMap<string, Uint8Array>): void {
		const bytes = sizeOf(files);
		if (bytes > maxCachedBytes) {
			return;
		}
		kept.set(key, files);
		keptBytes += bytes;
		for (const [oldest, oldestFiles] of kept) {
			if (keptBytes <= maxCachedBytes) {
				break;
			}
			kept.delete(oldest);
			keptBytes -= sizeOf(oldestFiles);
		}
	}

	/** The browser files of an archive, or none when it is not one that may be served. */
	async function unpack(version: ActiveVersion, bytes: Uint8Array): Promise<ReadonlyMap<string, Uint8Array>> {
		const described = `${JSON.stringify(version.id)} ${JSON.stringify(version.version)}`;
		try {
			const archive = await readArchive(bytes);
			if (archive.manifest.id !== version.id || archive.manifest.version !== version.version) {
				log(`The installed plugin ${described}'s files are not served: its stored archive is of another plugin or version.`);
				return new Map();
			}
			verifyArchive(archive, trustedKeys);
			if (createHash("sha256").update(signedText(archive.files)).digest("hex") !== version.signedTextSha256) {
				log(`The installed plugin ${described}'s files are not served: its stored archive is not the one installed.`);
				return new Map();
			}
			return new Map([...archive.files].filter(([name]) => isBrowserFileName(name)));
		} catch (error) {
			// Its message may name what is in the archive, so only its code is repeated.
			if (error instanceof PluginArchiveError) {
				log(`The installed plugin ${described}'s files are not served: its stored archive cannot be used (${error.code}).`);
				return new Map();
			}
			throw error;
		}
	}

	async function read(version: ActiveVersion, key: string): Promise<ReadonlyMap<string, Uint8Array>> {
		const bytes = await rows.archive(version);
		if (bytes === undefined) {
			// Removed since it was looked up: nothing to keep.
			return new Map();
		}
		const files = await unpack(version, bytes);
		// An archive that may not be served is kept too, as reading it again would refuse it again.
		keep(key, files);
		return files;
	}

	function browserFiles(version: ActiveVersion): Promise<ReadonlyMap<string, Uint8Array>> {
		const key = keyOf(version);
		const files = kept.get(key);
		if (files !== undefined) {
			kept.delete(key);
			kept.set(key, files);
			return Promise.resolve(files);
		}
		let underway = reading.get(key);
		if (underway === undefined) {
			underway = read(version, key).finally(() => reading.delete(key));
			reading.set(key, underway);
		}
		return underway;
	}

	return {
		async file({ id, version, hash, name }) {
			if (!isBrowserFileName(name) || !isShortHash(hash) || !couldBeInstalled(id, version)) {
				return undefined;
			}
			const signedTextSha256 = await rows.signedTextSha256(id, version);
			if (signedTextSha256 === undefined || shortHash(signedTextSha256) !== hash) {
				return undefined;
			}
			const contents = (await browserFiles({ id, version, signedTextSha256 })).get(name);
			return contents === undefined ? undefined : { contents, contentType: contentTypeOf(name) };
		},

		async stylesheet(version) {
			return (await browserFiles(version)).has(STYLESHEET);
		},
	};
}

const STORE = "plugin-files";

/** Reads the stored versions from Postgres. */
export function createPluginVersionRows(db: NodePgDatabase<typeof schema>): PluginVersionRows {
	return {
		async signedTextSha256(id, version) {
			try {
				const [row] = await db
					.select({ signedTextSha256: pluginVersions.signedTextSha256 })
					.from(pluginVersions)
					.where(and(eq(pluginVersions.pluginId, id), eq(pluginVersions.version, version)));
				return row?.signedTextSha256;
			} catch (error) {
				throw queryFailure(STORE, "lookup", error);
			}
		},

		async archive({ id, version, signedTextSha256 }) {
			try {
				const [row] = await db
					.select({ archive: pluginVersions.archive })
					.from(pluginVersions)
					.where(
						and(
							eq(pluginVersions.pluginId, id),
							eq(pluginVersions.version, version),
							// The plugin may have been removed since it was looked up, and the same version installed again from other files.
							eq(pluginVersions.signedTextSha256, signedTextSha256),
						),
					);
				return row?.archive;
			} catch (error) {
				throw queryFailure(STORE, "archive", error);
			}
		},
	};
}
