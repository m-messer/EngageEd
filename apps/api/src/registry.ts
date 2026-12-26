import { createQuestionRegistry, PluginRegistryError, type QuestionRegistry } from "@engageed/plugin-sdk";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import { PLUGINS } from "@engageed/plugins";

/** The registry the API dispatches every type-dependent step through: of server plugins (ADR-015). */
export type ServerRegistry = QuestionRegistry<ServerQuestionPlugin>;

/**
 * The registry of `plugins`, with the shared registry's boot checks and one
 * of the API's own: every plugin has a server part. The shared registry
 * cannot know it is on the server, so a plugin built only for the web app
 * passes it; here it throws `PluginRegistryError` naming the plugin, so a
 * missing part stops boot instead of failing the first request that needs it.
 */
export function createServerRegistry(plugins: readonly ServerQuestionPlugin[]): ServerRegistry {
	const registry = createQuestionRegistry(plugins);
	for (const plugin of registry.plugins) {
		const server: unknown = Object.prototype.hasOwnProperty.call(plugin, "server") ? plugin.server : undefined;
		if (typeof server !== "object" || server === null) {
			const pluginId = plugin.manifest.id;
			throw new PluginRegistryError(
				`The question type plugin ${pluginId} cannot be installed in the API: it has no server part.`,
				pluginId,
			);
		}
	}
	return registry;
}

let installed: ServerRegistry | undefined;

/**
 * The registry of the bundled `PLUGINS`, built the first time it is asked
 * for, so importing this module builds nothing. A service or router given no
 * registry of its own uses it; src/index.ts builds its own first, so a
 * malformed plugin stops boot before anything is connected.
 */
export function installedRegistry(): ServerRegistry {
	installed ??= createServerRegistry(PLUGINS);
	return installed;
}
