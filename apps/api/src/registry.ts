import { createQuestionRegistry, type QuestionRegistry } from "@engageed/plugin-sdk";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import { PLUGINS } from "@engageed/plugins";

/** The registry the API dispatches every type-dependent step through: of server plugins (ADR-015). */
export type ServerRegistry = QuestionRegistry<ServerQuestionPlugin>;

let installed: ServerRegistry | undefined;

/**
 * The registry of the bundled `PLUGINS`, built the first time it is asked
 * for, so importing this module builds nothing. A service or router given no
 * registry of its own uses it; src/index.ts builds its own first, so a
 * malformed plugin stops boot before anything is connected.
 */
export function installedRegistry(): ServerRegistry {
	installed ??= createQuestionRegistry(PLUGINS);
	return installed;
}
