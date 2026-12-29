import type { CheckerFacade } from "@engageed/checkers";
import { createServerRegistry, type ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import { createApiCheckerFacade, createApiPreviewCheckerFacade } from "./checkers";
import type { Config } from "./config";
import type { ServerRegistry } from "./registry";

/** What the API builds from its installed plugins before it opens any connection. */
export type QuestionTypes = {
	registry: ServerRegistry;
	/** The authoring facade: checks an instructor's references on save (ADR-013). */
	checkers: CheckerFacade;
	/** The preview facade (ADR-014). */
	previewCheckers: CheckerFacade;
};

/**
 * The registry of `plugins` and the two checker facades of its checked
 * plugins, configured from `config` (ADR-015). Pure: it opens no connection,
 * so src/index.ts calls it first, and a malformed plugin, or one whose
 * options refuse its variables, throws `PluginRegistryError` naming it
 * before anything is connected.
 */
export function buildQuestionTypes(
	plugins: readonly ServerQuestionPlugin[],
	config: Config,
	log?: (message: string) => void,
): QuestionTypes {
	const registry = createServerRegistry(plugins);
	return {
		registry,
		checkers: createApiCheckerFacade(config, log, registry),
		previewCheckers: createApiPreviewCheckerFacade(config, log, registry),
	};
}

// `node dist/plugins.js` is also the admin's command (ADR-016). The API
// imports this file without running it or loading the command's code.
if (require.main === module) {
	void import("./plugin-command").then(({ runPluginCommand }) => runPluginCommand(process.argv.slice(2)));
}
