import { PluginArchiveError, readArchive, type TrustedKey } from "@engageed/plugin-archive";
import { loadServerPlugin, PluginLoadError } from "@engageed/plugin-archive/load";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";

/** One version of an installed plugin as its rows hold it. */
export interface StoredPlugin {
	id: string;
	version: string;
	archive: Uint8Array;
}

/** What loading a stored plugin gave. The reason is one sentence that is safe to log. */
export type StoredPluginLoad = { status: "loaded"; plugin: ServerQuestionPlugin } | { status: "refused"; reason: string };

/**
 * Runs an installed plugin's stored version, unless its archive is not one
 * that may run: anyone who can write to the database can change it, and its
 * key can be taken off the list. An archive of another plugin or version than
 * its row names is refused before any of its code runs. Rejects only for a
 * failure that is not the archive's, such as a full disk.
 */
export async function loadStoredPlugin(
	{ id, version, archive: bytes }: StoredPlugin,
	trustedKeys: readonly TrustedKey[],
): Promise<StoredPluginLoad> {
	try {
		const archive = await readArchive(bytes);
		if (archive.manifest.id !== id || archive.manifest.version !== version) {
			return { status: "refused", reason: "Its stored archive is of another plugin or version." };
		}
		return { status: "loaded", plugin: await loadServerPlugin(archive, trustedKeys) };
	} catch (error) {
		// The errors' own messages may name what is in the archive, so only their codes are repeated.
		if (error instanceof PluginArchiveError) {
			return { status: "refused", reason: `Its stored archive cannot be used (${error.code}).` };
		}
		if (error instanceof PluginLoadError) {
			return { status: "refused", reason: `Its code cannot be run (${error.code}).` };
		}
		throw error;
	}
}
