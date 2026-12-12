import { createQuestionRegistry } from "@engageed/plugin-sdk";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import type { CheckerFacade } from "@engageed/checkers";
import { createWorkerCheckerFacade } from "./checkers";
import type { Config } from "./config";
import type { ServerRegistry } from "./registry";

/** What the worker builds from its installed plugins before it opens any connection. */
export type WorkerQuestionTypes = {
	registry: ServerRegistry;
	/** The facade the evaluate job checks answers through (ADR-013). */
	checkers: CheckerFacade;
};

/**
 * The registry of `plugins` and the checker facade of its checked plugins,
 * configured from `config` (ADR-015). Pure: it opens no connection, so
 * src/index.ts calls it first, and a malformed plugin, or one whose options
 * refuse its variables, throws `PluginRegistryError` naming it before
 * anything is connected.
 */
export function buildWorkerQuestionTypes(
	plugins: readonly ServerQuestionPlugin[],
	config: Config,
	log?: (message: string) => void,
): WorkerQuestionTypes {
	const registry = createQuestionRegistry(plugins);
	return { registry, checkers: createWorkerCheckerFacade(config, log, registry) };
}
