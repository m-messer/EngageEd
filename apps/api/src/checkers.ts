import { type CheckerFacade, createCheckerFacade } from "@engageed/checkers";
import type { QuestionRegistry } from "@engageed/plugin-sdk";
import { checkersFor, type ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import { checkerConfigFor, type StoredCheckerSettings } from "@engageed/plugin-host";
import type { Config } from "./config";
import { installedRegistry } from "./registry";

/**
 * The API's checker facade (ADR-012): an adapter for each checked plugin in
 * the registry (ADR-015), configured by its own variables, under the settings
 * stored with an installed one (ADR-016), and under the time limit of the
 * API's configuration. The API calls it only when an
 * instructor saves a question of a checked type (ADR-013). Throws
 * `PluginRegistryError` when a plugin's options refuse its configuration.
 */
export function createApiCheckerFacade(
	config: Config,
	log?: (message: string) => void,
	registry: QuestionRegistry<ServerQuestionPlugin> = installedRegistry(),
	storedSettings: StoredCheckerSettings = {},
): CheckerFacade {
	return createCheckerFacade({
		checkers: checkersFor(registry, checkerConfigFor(registry, config, storedSettings), "check"),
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
	storedSettings: StoredCheckerSettings = {},
): CheckerFacade {
	return createCheckerFacade({
		checkers: checkersFor(registry, checkerConfigFor(registry, config, storedSettings), "preview"),
		timeoutMs: config.checkerTimeoutMs,
		log,
	});
}
