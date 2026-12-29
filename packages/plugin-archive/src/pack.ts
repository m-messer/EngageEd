import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { pack } from "tar-stream";
import { inNameOrder, type ArchiveFiles } from "./archive-files.js";

const gzipBytes = promisify(gzip);

/** What every entry says of its file beside the name, so that nothing of the machine or the moment is packed. */
const FIXED_HEADER = { type: "file", mode: 0o644, uid: 0, gid: 0, mtime: new Date(0) } as const;

/**
 * Packs files, `SIGNATURE` among them, as a gzipped tar. The same files give
 * the same bytes each time with the same Node, so a build can be repeated and
 * compared. Another Node may compress them differently, so an install tells
 * versions apart by their signed text instead (ADR-016). Node writes no time
 * in the gzip header.
 */
export async function packArchive(files: ArchiveFiles): Promise<Uint8Array> {
	const tar = pack();
	for (const [name, contents] of inNameOrder(files)) {
		tar.entry({ ...FIXED_HEADER, name }, contents);
	}
	tar.finalize();
	const chunks: Uint8Array[] = [];
	for await (const chunk of tar) {
		chunks.push(chunk as Uint8Array);
	}
	return gzipBytes(Buffer.concat(chunks));
}
