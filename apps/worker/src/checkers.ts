import { type CheckerFacade, createCheckerFacade } from "@engageed/checkers";
import { checkerConfigFor, type StoredCheckerSettings } from "@engageed/plugin-host";
import { checkersFor } from "@engageed/plugin-sdk/server";
import type { Config } from "./config";
import { installedRegistry, type ServerRegistry } from "./registry";

/**
 * The worker's checker facade (ADR-012): an adapter for each checked plugin
 * in the registry (ADR-015), configured by its own variables, under the
 * settings stored with an installed one (ADR-016), and under the time limit
 * of the worker's configuration. A type without one fails as
 * unavailable, and its answers are stored as "could not check". Throws
 * `PluginRegistryError` when a plugin's options refuse its configuration.
 */
export function createWorkerCheckerFacade(
	config: Config,
	log?: (message: string) => void,
	registry: ServerRegistry = installedRegistry(),
	storedSettings: StoredCheckerSettings = {},
): CheckerFacade {
	return createCheckerFacade({
		checkers: checkersFor(registry, checkerConfigFor(registry, config, storedSettings), "check"),
		timeoutMs: config.checkerTimeoutMs,
		log,
	});
}
