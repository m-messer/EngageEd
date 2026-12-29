import type { RequestHandler } from "express";
import { PLUGIN_FILES_PATH } from "@engageed/shared";
import type { PluginFileReader, PluginFileRequest } from "../services/plugin-files";

/** A version's files never change, as its path holds the hash of what was signed. */
const CACHED_FOR_GOOD = "public, max-age=31536000, immutable";

const SERVED_METHODS = new Set(["GET", "HEAD"]);

/** The id, version, hash and file name. */
const SEGMENTS = 4;

/** A segment as `pluginFilePath` wrote it, decoded, or undefined when it is not one it could have written. */
function decodedSegment(segment: string): string | undefined {
	let decoded: string;
	try {
		decoded = decodeURIComponent(segment);
	} catch {
		return undefined;
	}
	// Only the one spelling, so no escape can say "." in another way, and nothing that could leave its folder.
	const isOneName = decoded !== "" && !decoded.startsWith(".") && !decoded.includes("/") && !decoded.includes("\\");
	return isOneName && encodeURIComponent(decoded) === segment ? decoded : undefined;
}

/** The file a path names, read exactly as written: one spelling, no dot segments, no trailing slash. */
function fileRequestOf(path: string): PluginFileRequest | undefined {
	const prefix = `${PLUGIN_FILES_PATH}/`;
	if (!path.startsWith(prefix)) {
		return undefined;
	}
	const segments = path.slice(prefix.length).split("/").map(decodedSegment);
	if (segments.length !== SEGMENTS) {
		return undefined;
	}
	const [id, version, hash, name] = segments;
	if (id === undefined || version === undefined || hash === undefined || name === undefined) {
		return undefined;
	}
	return { id, version, hash, name };
}

/**
 * Serves installed plugins' browser files at the path `pluginFilePath` gives,
 * to anyone, as students never sign in and a plugin's browser code holds no
 * secret (ADR-016). It reads the raw path itself rather than through a route,
 * whose matching ignores letter case and a trailing slash and decodes
 * escapes. Anything it does not serve goes on to the app's ordinary 404.
 */
export function servePluginFiles(files: PluginFileReader): RequestHandler {
	return async function servePluginFiles(req, res, next) {
		if (!SERVED_METHODS.has(req.method)) {
			next();
			return;
		}
		const wanted = fileRequestOf(req.path);
		if (wanted === undefined) {
			next();
			return;
		}
		const file = await files.file(wanted);
		if (file === undefined) {
			next();
			return;
		}
		res
			.status(200)
			.set({ "Content-Type": file.contentType, "Cache-Control": CACHED_FOR_GOOD, "X-Content-Type-Options": "nosniff" })
			.send(Buffer.from(file.contents.buffer, file.contents.byteOffset, file.contents.byteLength));
	};
}
