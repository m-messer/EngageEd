import { type CheckerFacade, createCheckerFacade } from "@engageed/checkers";
import type { QuestionRegistry } from "@engageed/plugin-sdk";
import { type CheckerConfigByType, checkersFor, type ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import { checkerVariablesOf, type Config } from "./config";
import { installedRegistry } from "./registry";

/**
 * Each checked plugin's settings: its own among the variables read at boot,
 * which a plugin installed since was not there to claim (ADR-016), under
 * those configured for its type.
 */
function checkerConfigFor(registry: QuestionRegistry<ServerQuestionPlugin>, config: Config): CheckerConfigByType {
	return Object.fromEntries(
		registry.plugins.flatMap(({ type, checked }) =>
			checked === undefined
				? []
				: [[type, { ...checkerVariablesOf(checked.envName, config.checkerVariables), ...config.checkerConfigByType[type] }]],
		),
	);
}

/**
 * The API's checker facade (ADR-012): an adapter for each checked plugin in
 * the registry (ADR-015), configured by its own variables and under the time
 * limit of the API's configuration. The API calls it only when an
 * instructor saves a question of a checked type (ADR-013). Throws
 * `PluginRegistryError` when a plugin's options refuse its configuration.
 */
export function createApiCheckerFacade(
	config: Config,
	log?: (message: string) => void,
	registry: QuestionRegistry<ServerQuestionPlugin> = installedRegistry(),
): CheckerFacade {
	return createCheckerFacade({
		checkers: checkersFor(registry, checkerConfigFor(registry, config), "check"),
		timeoutMs: config.checkerTimeoutMs,
		log,
	});
}

/**
 * The facade of the preview route (ADR-014): each checked plugin's adapter
 * made for previews, which a plugin may send to a pool of their own. Only
 * the preview route uses it.
 */
export function createApiPreviewCheckerFacade(
	config: Config,
	log?: (message: string) => void,
	registry: QuestionRegistry<ServerQuestionPlugin> = installedRegistry(),
): CheckerFacade {
	return createCheckerFacade({
		checkers: checkersFor(registry, checkerConfigFor(registry, config), "preview"),
		timeoutMs: config.checkerTimeoutMs,
		log,
	});
}
