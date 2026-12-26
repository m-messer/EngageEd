import type { TrustedKey } from "@engageed/plugin-archive";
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
export async function loadStoredPlugin(_stored: StoredPlugin, _trustedKeys: readonly TrustedKey[]): Promise<StoredPluginLoad> {
	throw new Error("Loading a stored plugin is not implemented yet.");
}
