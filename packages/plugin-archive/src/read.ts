import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { pluginManifestSchema, type PluginManifest } from "@engageed/plugin-sdk";
import { extract } from "tar-stream";
import {
	isArchiveFileName,
	MANIFEST_FILE,
	REQUIRED_FILES,
	SIGNATURE_FILE,
	type PluginArchive,
} from "./archive-files.js";
import { PluginArchiveError } from "./errors.js";
import { parseJson, printable } from "./text.js";

const gunzipBytes = promisify(gunzip);

export interface ReadArchiveLimits {
	/** The most bytes the archive may unpack to, counted while unpacking. */
	maxUnpackedBytes?: number;
}

/**
 * The most bytes an archive unpacks to unless the caller says otherwise: 20
 * MiB. A plugin's browser code goes to students' phones, so it is far smaller,
 * and the rest is left for server code that carries its own libraries. It is
 * still little enough for each API replica and worker to hold in memory while
 * it reads a plugin, which it does before it can check the signature.
 */
export const DEFAULT_MAX_UNPACKED_BYTES = 20 * 1024 * 1024;

/**
 * The most entries an archive holds, `SIGNATURE` included. The size limit
 * alone would let in tens of thousands of empty files; a bundler writes a
 * chunk for each component or library it loads on demand, some hundreds at most.
 */
export const MAX_ARCHIVE_ENTRIES = 1000;

/** Unpacks an archive and checks its shape. It does not check the signature. */
export async function readArchive(bytes: Uint8Array, limits: ReadArchiveLimits = {}): Promise<PluginArchive> {
	const tar = await unzip(bytes, limits.maxUnpackedBytes ?? DEFAULT_MAX_UNPACKED_BYTES);
	const files = await readEntries(tar);
	for (const name of REQUIRED_FILES) {
		if (!files.has(name)) {
			throw new PluginArchiveError("missing_file", `The archive has no ${name}.`);
		}
	}
	const manifest = parseManifest(files.get(MANIFEST_FILE) ?? new Uint8Array());
	const signature = files.get(SIGNATURE_FILE) ?? new Uint8Array();
	files.delete(SIGNATURE_FILE);
	return { manifest, files, signature };
}

/** Unzips an archive. Node stops at the limit, so a small archive that unpacks to a huge one never fills memory. */
async function unzip(bytes: Uint8Array, maxUnpackedBytes: number): Promise<Uint8Array> {
	let tar: Uint8Array;
	try {
		tar = await gunzipBytes(bytes, { maxOutputLength: maxUnpackedBytes });
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ERR_BUFFER_TOO_LARGE") {
			throw new PluginArchiveError("too_large", `The archive unpacks to more than ${maxUnpackedBytes} bytes.`);
		}
		throw unreadable();
	}
	// Even a tar of no files has an end marker.
	if (tar.length === 0) {
		throw unreadable();
	}
	return tar;
}

/** Reads a tar's entries, refusing the first that an archive may not hold. Leaving the loop early destroys the tar's stream. */
async function readEntries(tar: Uint8Array): Promise<Map<string, Uint8Array>> {
	const files = new Map<string, Uint8Array>();
	const entries = extract();
	entries.end(tar);
	try {
		for await (const entry of entries) {
			const { name, type } = entry.header;
			checkEntry(name, type, files);
			const chunks: Uint8Array[] = [];
			for await (const chunk of entry) {
				chunks.push(chunk as Uint8Array);
			}
			files.set(name, Buffer.concat(chunks));
		}
	} catch (error) {
		throw error instanceof PluginArchiveError ? error : unreadable();
	}
	return files;
}

/** Throws unless an entry is a plain file of an allowed name that the archive has not had yet, within the limit on entries. */
function checkEntry(name: string, type: string | null, filesBefore: ReadonlyMap<string, Uint8Array>): void {
	if (filesBefore.size >= MAX_ARCHIVE_ENTRIES) {
		throw new PluginArchiveError("too_large", `The archive holds more than ${MAX_ARCHIVE_ENTRIES} files.`);
	}
	if (type !== "file") {
		throw new PluginArchiveError("not_a_file", `The archive's entry "${printable(name)}" is not a plain file.`);
	}
	if (!isArchiveFileName(name)) {
		throw new PluginArchiveError("unexpected_file", `The archive holds "${printable(name)}", which a plugin's archive may not.`);
	}
	if (filesBefore.has(name)) {
		throw new PluginArchiveError("duplicate_file", `The archive holds ${name} more than once.`);
	}
}

function parseManifest(contents: Uint8Array): PluginManifest {
	const json = parseJson(contents);
	if (json === undefined) {
		throw new PluginArchiveError("invalid_manifest", `The archive's ${MANIFEST_FILE} is not JSON.`);
	}
	const parsed = pluginManifestSchema.safeParse(json);
	if (!parsed.success) {
		const problems = parsed.error.issues.map(({ path, message }) =>
			printable(path.length > 0 ? `${path.join(".")}: ${message}` : message),
		);
		throw new PluginArchiveError(
			"invalid_manifest",
			`The archive's ${MANIFEST_FILE} is not a plugin's manifest. ${problems.join(" ")}`,
		);
	}
	return parsed.data;
}

function unreadable(): PluginArchiveError {
	return new PluginArchiveError("unreadable", "The archive is not a whole gzipped tar. It may be damaged or cut short.");
}
