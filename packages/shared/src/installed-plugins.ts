import { z } from "zod";

/*
 * Plugins installed while EngageEd runs (ADR-016): what the API tells the
 * browser about them, and what an install tells every running process. The
 * bundled plugins are part of the build and never listed here.
 */

/**
 * The response header that carries the digest of the installed plugins. A
 * browser holding another digest reads the list again before it uses the
 * response, so it has a type's code before it shows a question of that type.
 */
export const INSTALLED_PLUGINS_HEADER = "X-EngageEd-Plugins";

/** The Valkey channel an install, upgrade, enable, disable or removal is announced on. */
export const PLUGINS_CHANGED_CHANNEL = "engageed:plugins:changed";

/** The path the installed plugins' files are served under, outside `/api` as they are public code. */
export const PLUGIN_FILES_PATH = "/plugins";

/** One enabled installed plugin, as the browser needs it. */
export const installedPluginSchema = z.object({
	/** The plugin's id, which is its question type. */
	id: z.string().min(1),
	version: z.string().min(1),
	/** Whether the plugin has a `web.css` to load before its code. */
	stylesheet: z.boolean(),
	/**
	 * A short hash of the version's signed text. A plugin removed and installed
	 * again under the same version with other files gets other paths, so a
	 * browser never uses the files it cached for the earlier ones.
	 */
	hash: z.string().min(1),
});

export type InstalledPlugin = z.infer<typeof installedPluginSchema>;

/** `GET /api/plugins`: public, as students never sign in. */
export const installedPluginsResponseSchema = z.object({
	/**
	 * Opaque; equal digests mean the same plugins enabled at the same
	 * versions, whether or not the answering process loaded them all.
	 */
	digest: z.string().min(1),
	/** Those the answering process loaded, in the order instructors are offered them, after the bundled types. */
	plugins: z.array(installedPluginSchema),
});

export type InstalledPluginsResponse = z.infer<typeof installedPluginsResponseSchema>;

/**
 * The message on `PLUGINS_CHANGED_CHANNEL`. It only prompts a process to read
 * the table again, which is the truth; `pluginId` is for its log.
 */
export const pluginsChangedMessageSchema = z.object({ pluginId: z.string().min(1) });

export type PluginsChangedMessage = z.infer<typeof pluginsChangedMessageSchema>;

/** The path one file of a plugin version is served at. A version's files never change, so it is cached for good. */
export function pluginFilePath({ id, version, hash }: Pick<InstalledPlugin, "id" | "version" | "hash">, file: string): string {
	return [PLUGIN_FILES_PATH, ...[id, version, hash, file].map((segment) => encodeURIComponent(segment))].join("/");
}
