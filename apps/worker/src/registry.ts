import { createServerRegistry, type ServerRegistry } from "@engageed/plugin-sdk/server";
import { PLUGINS } from "@engageed/plugins";

/** The registry the worker dispatches every type-dependent step through: of server plugins (ADR-015). */
export type { ServerRegistry };

/** Whether the registry has the type's plugin, in a version that reads content stored at this one. */
export function readsContentOf(registry: ServerRegistry, { type, contentVersion }: { type: string; contentVersion: number }): boolean {
	const plugin = registry.plugin(type);
	return plugin !== undefined && contentVersion <= plugin.shared.contentVersion;
}

let installed: ServerRegistry | undefined;

/**
 * The registry of the bundled `PLUGINS`, built the first time it is asked
 * for, so importing this module builds nothing. A processor given no
 * registry of its own uses it; src/index.ts builds its own first, so a
 * malformed plugin, or one with no server part, stops boot before anything
 * is connected.
 */
export function installedRegistry(): ServerRegistry {
	installed ??= createServerRegistry(PLUGINS);
	return installed;
}
