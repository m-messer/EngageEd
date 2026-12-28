import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { schema } from "@engageed/db";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import type { Config } from "../config";

/** Why a plugin cannot be installed or changed, for reasons the archive and its code cannot know. */
export type PluginInstallErrorCode =
	/** `PLUGIN_TRUSTED_KEYS` is empty, so no archive can be trusted. */
	| "no_trusted_keys"
	/** The id is a bundled plugin's. */
	| "bundled_plugin"
	/** The manifest's `requires` leaves out the plugin contract version this EngageEd implements. */
	| "unsupported_contract"
	/** The version is installed already, from other files. */
	| "different_files"
	/** The version's `contentVersion` is lower than the active version's. */
	| "older_content"
	/** The active version cannot be loaded, so its `contentVersion` cannot be compared. */
	| "active_version_unreadable"
	/** The plugin's checker cannot be made. */
	| "checker_failed"
	/** A question of the plugin's type is on screen in a live session. */
	| "on_screen"
	/** No installed plugin has the id. */
	| "not_installed"
	/** Only a disabled plugin can be removed. */
	| "still_enabled";

/** The message is one sentence for the admin. It repeats nothing of the archive but its id and version. */
export class PluginInstallError extends Error {
	readonly code: PluginInstallErrorCode;

	constructor(code: PluginInstallErrorCode, message: string) {
		super(message);
		this.name = "PluginInstallError";
		this.code = code;
	}
}

/**
 * What became of telling the running processes about a change. `failed` does
 * not undo the change: they find it at their next periodic check.
 */
export type Announcement = "sent" | "failed" | "not_needed";

export type InstallResult = {
	id: string;
	version: string;
	/** `replaced` means another version was active before; `unchanged` means these files already were. */
	outcome: "installed" | "replaced" | "unchanged";
	announcement: Announcement;
};

export type ChangeResult = {
	/** False when the plugin was already so. */
	changed: boolean;
	announcement: Announcement;
};

export type InstalledPluginStatus = {
	id: string;
	/** The active version. */
	version: string;
	enabled: boolean;
};

/** The plugins installed while EngageEd runs (ADR-016). Only an admin's command changes them. */
export type InstalledPluginStore = {
	/**
	 * Installs an archive's version and makes it the active one. Throws
	 * `PluginArchiveError`, `PluginLoadError`, `PluginRegistryError` or
	 * `PluginInstallError`, having written and announced nothing.
	 */
	install(archive: Uint8Array): Promise<InstallResult>;
	/** Every installed plugin, the one installed first at the front. */
	list(): Promise<InstalledPluginStatus[]>;
	enable(id: string): Promise<ChangeResult>;
	disable(id: string): Promise<ChangeResult>;
	/** Deletes a disabled plugin and all its versions. Its questions stay stored, and are unavailable. */
	remove(id: string): Promise<ChangeResult>;
};

export type InstalledPluginStoreOptions = {
	/** The trusted keys, and what the trial checker facades are configured with. */
	config: Config;
	/** Where changes are announced: a Valkey connection. */
	redis: { publish(channel: string, message: string): Promise<unknown> };
	/** The plugins in the build; `PLUGINS` when left out. */
	bundled?: readonly ServerQuestionPlugin[];
};

export function createInstalledPluginStore(
	_db: NodePgDatabase<typeof schema>,
	_options: InstalledPluginStoreOptions,
): InstalledPluginStore {
	const notImplemented = async (): Promise<never> => {
		throw new Error("Installing plugins is not implemented yet.");
	};
	return {
		install: notImplemented,
		list: notImplemented,
		enable: notImplemented,
		disable: notImplemented,
		remove: notImplemented,
	};
}
