import type { TrustedKey } from "@engageed/plugin-archive";
import type { ActiveVersion, InstalledPluginSource } from "./installed-plugins.js";
import { loadStoredPlugin, type StoredPluginLoad } from "./stored-plugin.js";

/** How long one plugin may take to load before it is left out. Plugins load side by side, so several slow ones cost this once. */
export const PLUGIN_LOAD_TIMEOUT_MS = 10_000;

/** How long a plugin that failed to load is left alone before it is tried again. */
export const PLUGIN_LOAD_RETRY_MS = 5 * 60_000;

/** What became of loading one version of a plugin. */
export interface PluginLoad {
	readonly id: string;
	/** The version being loaded. */
	readonly version: ActiveVersion;
	/** Undefined until the code has finished loading, which may be never. */
	outcome: StoredPluginLoad | undefined;
	/** When the outcome came, by the process's own clock. */
	endedAt: number;
	/** Why the plugin was last logged as left out, so the same is not logged again. */
	reported: string | undefined;
}

export interface PluginLoads {
	/**
	 * Loads the versions that are new, or whose last failure is old enough,
	 * and gives every listed one's load, in the same order. One whose archive
	 * is gone has none. Rejects, having started nothing, when an archive
	 * cannot be read. Calls must not overlap.
	 */
	follow(listed: readonly ActiveVersion[]): Promise<PluginLoad[]>;
}

function keyOf({ id, version, signedTextSha256 }: ActiveVersion): string {
	return JSON.stringify([id, version, signedTextSha256]);
}

/** Ends with the work, or at the time limit when that is first. */
async function withinTimeLimit(work: Promise<void>): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	const limit = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, PLUGIN_LOAD_TIMEOUT_MS);
		timer.unref();
	});
	try {
		await Promise.race([work, limit]);
	} finally {
		clearTimeout(timer);
	}
}

export function createPluginLoads(source: InstalledPluginSource, trustedKeys: readonly TrustedKey[]): PluginLoads {
	/*
	 * Holds the listed versions, and those no longer listed that have not
	 * finished: starting one of these again if it came back would hold another
	 * copy of its archive for ever. So beyond what is installed it grows only
	 * with each different archive that hangs, whose code Node keeps in memory
	 * anyway, and never with the number of refreshes.
	 */
	const loads = new Map<string, PluginLoad>();

	function isDue(version: ActiveVersion): boolean {
		const load = loads.get(keyOf(version));
		return load === undefined || (load.outcome?.status === "refused" && performance.now() - load.endedAt >= PLUGIN_LOAD_RETRY_MS);
	}

	/** Runs a version's code, and never rejects. */
	async function start(version: ActiveVersion, archive: Uint8Array): Promise<void> {
		const load: PluginLoad = {
			id: version.id,
			version: { id: version.id, version: version.version, signedTextSha256: version.signedTextSha256 },
			outcome: undefined,
			endedAt: 0,
			reported: loads.get(keyOf(version))?.reported,
		};
		loads.set(keyOf(version), load);
		try {
			load.outcome = await loadStoredPlugin({ id: version.id, version: version.version, archive }, trustedKeys);
		} catch {
			load.outcome = { status: "refused", reason: "This process failed to load it." };
		}
		load.endedAt = performance.now();
	}

	function forgetUnlisted(listed: readonly ActiveVersion[]): void {
		const listedKeys = new Set(listed.map(keyOf));
		for (const [key, load] of loads) {
			if (!listedKeys.has(key) && load.outcome !== undefined) {
				loads.delete(key);
			}
		}
	}

	return {
		async follow(listed) {
			const due = await Promise.all(
				listed.filter(isDue).map(async (version) => ({ version, archive: await source.archive(version) })),
			);
			await Promise.all(
				due.map(async ({ version, archive }) => {
					if (archive !== undefined) {
						await withinTimeLimit(start(version, archive));
					}
				}),
			);
			forgetUnlisted(listed);
			return listed.map((version) => loads.get(keyOf(version))).filter((load) => load !== undefined);
		},
	};
}
