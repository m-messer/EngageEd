import type { CheckerFacade } from "@engageed/checkers";
import { createServerRegistry, type ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import { createApiCheckerFacade, createApiPreviewCheckerFacade } from "./checkers";
import type { Config } from "./config";
import type { ServerRegistry } from "./registry";

/** The checker facades of the checked plugins in one registry. */
export type QuestionCheckers = {
	/** The authoring facade: checks an instructor's references on save (ADR-013). */
	checkers: CheckerFacade;
	/** The preview facade (ADR-014). */
	previewCheckers: CheckerFacade;
};

export type QuestionTypes = QuestionCheckers & { registry: ServerRegistry };

/**
 * The two checker facades of a registry's checked plugins, configured from
 * `config`. It only builds, so a plugin host also calls it to try a plugin
 * (ADR-016). Throws `PluginRegistryError` when a plugin's options refuse its
 * variables.
 */
export function buildQuestionCheckers(registry: ServerRegistry, config: Config, log?: (message: string) => void): QuestionCheckers {
	return {
		checkers: createApiCheckerFacade(config, log, registry),
		previewCheckers: createApiPreviewCheckerFacade(config, log, registry),
	};
}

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
	return { registry, ...buildQuestionCheckers(registry, config, log) };
}

// `node dist/plugins.js` is also the admin's command (ADR-016). The API
// imports this file without running it or loading the command's code.
if (require.main === module) {
	void import("./plugin-command").then(({ runPluginCommand }) => runPluginCommand(process.argv.slice(2)));
}
