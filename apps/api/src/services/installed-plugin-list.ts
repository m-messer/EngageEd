import type { ActiveVersion, PluginSnapshot } from "@engageed/plugin-host";
import type { InstalledPluginsResponse } from "@engageed/shared";

/**
 * How many hexadecimal digits of a version's signed text's SHA-256 its files'
 * paths carry: enough that a version installed again from other files gets
 * other paths, and short enough to read in a log.
 */
export const PLUGIN_HASH_LENGTH = 16;

/** The hash in a version's files' paths (ADR-016). */
export function shortHash(signedTextSha256: string): string {
	return signedTextSha256.slice(0, PLUGIN_HASH_LENGTH);
}

export type InstalledPluginListOptions = {
	/** The request's snapshot of the plugins, whose digest the response's header carries too. */
	current: () => Pick<PluginSnapshot<unknown>, "digest" | "loaded">;
	/** Whether a version's archive holds a `web.css`. */
	stylesheet: (version: ActiveVersion) => Promise<boolean>;
};

export type InstalledPluginList = {
	/** The enabled installed plugins this process loaded, for `GET /api/plugins`. */
	list(): Promise<InstalledPluginsResponse>;
};

/**
 * Lists the installed plugins the request's snapshot loaded, so a browser is
 * never offered a type this process would refuse, beside the snapshot's
 * digest, which covers every plugin the table enables: it agrees with the
 * header of the same response and with every replica. A snapshot never
 * changes, so its list is worked out once and kept for as long as it lives.
 */
export function createInstalledPluginList({ current, stylesheet }: InstalledPluginListOptions): InstalledPluginList {
	const lists = new WeakMap<object, Promise<InstalledPluginsResponse>>();

	async function listOf({ digest, loaded }: Pick<PluginSnapshot<unknown>, "digest" | "loaded">): Promise<InstalledPluginsResponse> {
		const plugins = await Promise.all(
			loaded.map(async (version) => ({
				id: version.id,
				version: version.version,
				stylesheet: await stylesheet(version),
				hash: shortHash(version.signedTextSha256),
			})),
		);
		return { digest, plugins };
	}

	return {
		list() {
			const snapshot = current();
			let listed = lists.get(snapshot);
			if (listed === undefined) {
				listed = listOf(snapshot);
				lists.set(snapshot, listed);
				// A failure, such as Postgres not answering, is not kept: the next request asks again.
				listed.catch(() => lists.delete(snapshot));
			}
			return listed;
		},
	};
}
