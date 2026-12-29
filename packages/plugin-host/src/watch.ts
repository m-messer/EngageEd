import { PLUGINS_CHANGED_CHANNEL } from "@engageed/shared";
import type { PluginHost } from "./host.js";

/** How often a process compares its plugins with the table, since an announcement can be missed. */
export const PLUGIN_CHECK_INTERVAL_MS = 30_000;

/** The part of an ioredis client the watch uses. */
export interface PluginsSubscriber {
	subscribe(channel: string): Promise<unknown>;
	unsubscribe(channel: string): Promise<unknown>;
	on(event: "ready", listener: () => void): unknown;
	on(event: "message", listener: (channel: string, message: string) => void): unknown;
	off(event: "ready", listener: () => void): unknown;
	off(event: "message", listener: (channel: string, message: string) => void): unknown;
}

export interface PluginWatch {
	/** Ends the periodic check and the subscription. The connection stays open: whoever opened it closes it. */
	stop(): void;
}

/**
 * Keeps a host up to date: it refreshes on each announcement, whatever its
 * message says, at every interval, and each time the subscription is
 * confirmed, at the start and after an outage, as announcements before that
 * went unheard.
 *
 * Resolves once the first refresh has ended, so the caller can start serving
 * with the installed plugins. It does not wait for the subscription, which
 * may be long in coming while Valkey is down.
 */
export async function watchInstalledPlugins(
	host: Pick<PluginHost<unknown>, "refresh">,
	subscriber: PluginsSubscriber,
): Promise<PluginWatch> {
	let stopped = false;

	function refresh(): void {
		if (!stopped) {
			void host.refresh();
		}
	}

	async function subscribe(): Promise<void> {
		try {
			await subscriber.subscribe(PLUGINS_CHANGED_CHANNEL);
		} catch {
			// The connection is down. It is tried again when it comes back, and the periodic check goes on meanwhile.
			return;
		}
		refresh();
	}

	async function unsubscribe(): Promise<void> {
		try {
			await subscriber.unsubscribe(PLUGINS_CHANGED_CHANNEL);
		} catch {
			// A connection that is down has no subscription to end.
		}
	}

	const onReady = (): void => void subscribe();
	const onMessage = (channel: string): void => {
		if (channel === PLUGINS_CHANGED_CHANNEL) {
			refresh();
		}
	};

	subscriber.on("ready", onReady);
	subscriber.on("message", onMessage);
	const timer = setInterval(refresh, PLUGIN_CHECK_INTERVAL_MS);
	timer.unref();
	void subscribe();
	await host.refresh();

	return {
		stop() {
			if (stopped) {
				return;
			}
			stopped = true;
			clearInterval(timer);
			subscriber.off("ready", onReady);
			subscriber.off("message", onMessage);
			void unsubscribe();
		},
	};
}
