import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { types } from "node:util";
import type { CheckerFacade } from "@engageed/checkers";
import type { TrustedKey } from "@engageed/plugin-archive";
import { createServerRegistry, type ServerQuestionPlugin, type ServerRegistry } from "@engageed/plugin-sdk/server";
import { disallowedCheckerSetting } from "./checker-hosts.js";
import type { StoredCheckerSettings } from "./checker-variables.js";
import { delegatingFacade, delegatingRegistry } from "./delegates.js";
import type { ActiveVersion, InstalledPluginSource } from "./installed-plugins.js";
import { createPluginLoads, type PluginLoad } from "./loads.js";

export { PLUGIN_LOAD_RETRY_MS, PLUGIN_LOAD_TIMEOUT_MS } from "./loads.js";

/** The plugins a process has at one moment, and what it built from them. Never changed: another takes its place. */
export interface PluginSnapshot<Parts> {
	/** The bundled plugins, then the installed ones that load, in the order they were installed. */
	readonly registry: ServerRegistry;
	/** What the app built from the registry. */
	readonly parts: Parts;
	/**
	 * Opaque. Equal on every replica for the same enabled plugins, versions
	 * and files in the same order. It covers what the table enables, whether
	 * or not this process could load it, so one replica's trouble does not
	 * make its digest differ from the others'.
	 */
	readonly digest: string;
	/**
	 * Each enabled installed plugin's active version, in the order the
	 * registry tries them: what the digest covers, so loaded or not.
	 */
	readonly installed: readonly ActiveVersion[];
	/**
	 * The active version of each installed plugin the registry holds, in its
	 * order: those of `installed` this process loaded and kept, which may be
	 * fewer than another replica keeps.
	 */
	readonly loaded: readonly ActiveVersion[];
}

export interface PluginHostOptions<Parts> {
	/** The plugins in the build, which are in every snapshot, ahead of any installed one. */
	bundled: readonly ServerQuestionPlugin[];
	source: InstalledPluginSource;
	trustedKeys: readonly TrustedKey[];
	/**
	 * The hosts a URL in a plugin's stored checker settings may name, as
	 * PLUGIN_CHECKER_HOSTS lists them. A plugin whose settings name another is
	 * left out, as the settings may have been stored by a process allowed more.
	 */
	checkerHosts: readonly string[];
	/**
	 * Builds the app's own parts, its checker facades, from a registry and the
	 * installed plugins' stored checker settings, by type. It throws when a
	 * plugin's checker cannot be made. It is also called to try a plugin, so
	 * it must do nothing but build.
	 */
	buildParts: (registry: ServerRegistry, storedSettings: StoredCheckerSettings) => Parts;
	/** Takes one line. No line repeats a key, an archive's content or what a plugin's code threw. */
	log: (message: string) => void;
}

/**
 * Holds a process's current snapshot of its plugins (ADR-016), and swaps it
 * for a new one when the installed plugins change.
 *
 * A plugin that does not load, does not fit the registry or whose checker
 * cannot be made is left out, and the rest stay. Each is tried beside the
 * bundled plugins and those installed before it that were kept, so of two
 * that clash the one installed first stays, on every process. One that is
 * left out takes no other's place.
 */
export interface PluginHost<Parts> {
	/** The snapshot of the run this is called in, or the newest outside any run. */
	current(): PluginSnapshot<Parts>;
	/**
	 * Reads the installed plugins and swaps in a new snapshot if they changed.
	 * Every change committed before the call is in the snapshot once it ends.
	 * It never rejects: when the plugins cannot be read, the snapshot stays.
	 */
	refresh(): Promise<void>;
	/**
	 * Runs work, an HTTP request or a job, on the snapshot that is newest when
	 * it starts, until it ends. Within another run, the outer one's is kept.
	 *
	 * Work that gives a promise ends when that settles, and lets go of its
	 * snapshot then: whatever it left behind, such as a connection it opened,
	 * sees the newest from there on. Any other work may only have started
	 * something, as Express's next does, so what it started keeps the snapshot
	 * for as long as it lives.
	 */
	run<Result>(work: () => Result): Result;
	/**
	 * Refreshes, then moves the run this is called in, with every run within
	 * or around it, to the newest snapshot. Outside a run it only refreshes.
	 * For work that would otherwise be dropped for want of a plugin.
	 */
	catchUp(): Promise<void>;
	/** A registry that asks the current snapshot's each time, for services that keep the one they are given. */
	readonly registry: ServerRegistry;
	/** A checker facade that asks one of the current snapshot's each time. */
	facade(select: (parts: Parts) => CheckerFacade): CheckerFacade;
}

/** One piece of work and the runs within it. It has no snapshot once it has ended. */
interface Run<Parts> {
	snapshot: PluginSnapshot<Parts> | undefined;
}

/** A digest of what the table enables. It is public, so it covers no setting. */
function digestOf(listed: readonly ActiveVersion[]): string {
	const versions = listed.map(({ id, version, signedTextSha256 }) => [id, version, signedTextSha256]);
	return createHash("sha256").update(JSON.stringify(versions)).digest("hex");
}

/** Stored checker settings, by plugin id. */
type SettingsById = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

/** Equal for the same listed plugins' same settings, in whatever order their keys were read. Kept in memory only. */
function settingsKeyOf(listed: readonly ActiveVersion[], settingsById: SettingsById): string {
	const settings = listed.map(({ id }) => [
		id,
		Object.entries(Object.hasOwn(settingsById, id) ? settingsById[id] : {}).sort(([one], [other]) => (one < other ? -1 : 1)),
	]);
	return JSON.stringify(settings);
}

/** Why a plugin's stored checker settings may not be used, or undefined when they may. */
function settingsRefusal(settings: Readonly<Record<string, unknown>>, checkerHosts: readonly string[]): string | undefined {
	if (!Object.values(settings).every((value) => typeof value === "string")) {
		return "Its stored checker settings are not all text.";
	}
	const disallowed = disallowedCheckerSetting(settings as Readonly<Record<string, string>>, checkerHosts);
	if (disallowed?.reason === "host") {
		return "Its stored checker settings name a host that PLUGIN_CHECKER_HOSTS does not allow.";
	}
	if (disallowed?.reason === "scheme") {
		return "Its stored checker settings hold a URL that is not http or https.";
	}
	return undefined;
}

/** Versions as a snapshot holds them, which nothing can change. */
function frozenCopy(versions: readonly ActiveVersion[]): readonly ActiveVersion[] {
	return Object.freeze(versions.map(({ id, version, signedTextSha256 }) => Object.freeze({ id, version, signedTextSha256 })));
}

/**
 * Makes a host that holds the bundled plugins alone until its first refresh.
 * Throws when they cannot be built, which stops the process.
 */
export function createPluginHost<Parts>({
	bundled,
	source,
	trustedKeys,
	checkerHosts,
	buildParts,
	log,
}: PluginHostOptions<Parts>): PluginHost<Parts> {
	const runs = new AsyncLocalStorage<Run<Parts> | undefined>();
	const loads = createPluginLoads(source, trustedKeys);
	const bundledRegistry = createServerRegistry(bundled);
	const bundledParts = buildParts(bundledRegistry, {});

	let newest: PluginSnapshot<Parts> = Object.freeze({
		registry: bundledRegistry,
		parts: bundledParts,
		digest: digestOf([]),
		installed: Object.freeze([]),
		loaded: Object.freeze([]),
	});
	/** The installed plugins the newest snapshot was built from, those that did not fit included. */
	let builtFrom: readonly ServerQuestionPlugin[] = [];
	/** The settings the newest snapshot was built with. */
	let builtWithSettings = settingsKeyOf([], {});
	let unreadable = false;
	/** The refresh that is reading, and the one that follows it, which every call made meanwhile shares. */
	let running: Promise<void> | undefined;
	let following: Promise<void> | undefined;

	/** Logs that a plugin is left out, unless that was the last thing said of it. */
	function leaveOut(load: PluginLoad, reason: string): void {
		if (load.reported !== reason) {
			load.reported = reason;
			// As JSON, so an id somebody wrote into the table cannot break the line.
			log(`The installed plugin ${JSON.stringify(load.id)} is left out. ${reason}`);
		}
	}

	/** Builds a snapshot, trying each plugin beside the bundled ones and those kept before it. */
	function build(
		loaded: readonly { load: PluginLoad; plugin: ServerQuestionPlugin }[],
		listed: readonly ActiveVersion[],
		settingsById: SettingsById,
	): PluginSnapshot<Parts> {
		let kept: { registry: ServerRegistry; parts: Parts; storedSettings: StoredCheckerSettings } = {
			registry: bundledRegistry,
			parts: bundledParts,
			storedSettings: {},
		};
		const keptVersions: ActiveVersion[] = [];
		for (const { load, plugin } of loaded) {
			const checkerSettings = Object.hasOwn(settingsById, load.id) ? settingsById[load.id] : {};
			const refusal = settingsRefusal(checkerSettings, checkerHosts);
			if (refusal !== undefined) {
				leaveOut(load, refusal);
				continue;
			}
			// What either step throws may be the plugin's own words, whatever its class, so it goes no further.
			let registry: ServerRegistry;
			try {
				registry = createServerRegistry([...kept.registry.plugins, plugin]);
			} catch {
				leaveOut(load, "It is malformed, or clashes with a bundled plugin or one installed before it.");
				continue;
			}
			// Checked as text above.
			const storedSettings = { ...kept.storedSettings, [plugin.type]: checkerSettings as Readonly<Record<string, string>> };
			try {
				kept = { registry, parts: buildParts(registry, storedSettings), storedSettings };
			} catch {
				leaveOut(load, "Its checker cannot be made with its settings.");
				continue;
			}
			keptVersions.push(load.version);
			load.reported = undefined;
		}
		return Object.freeze({ registry: kept.registry, parts: kept.parts, digest: digestOf(listed), installed: frozenCopy(listed), loaded: frozenCopy(keptVersions) });
	}

	async function update(): Promise<void> {
		let listed: ActiveVersion[];
		let settingsById: SettingsById;
		let current: PluginLoad[];
		try {
			listed = await source.list();
			settingsById = await source.checkerSettings();
			current = await loads.follow(listed);
		} catch {
			if (!unreadable) {
				unreadable = true;
				log("The installed plugins cannot be read, so the ones already running stay until they can.");
			}
			return;
		}
		unreadable = false;

		const loaded: { load: PluginLoad; plugin: ServerQuestionPlugin }[] = [];
		for (const load of current) {
			if (load.outcome === undefined) {
				leaveOut(load, "Its code has not finished loading.");
			} else if (load.outcome.status === "refused") {
				leaveOut(load, load.outcome.reason);
			} else {
				loaded.push({ load, plugin: load.outcome.plugin });
			}
		}
		const digest = digestOf(listed);
		const settingsKey = settingsKeyOf(listed, settingsById);
		const isUnchanged =
			digest === newest.digest &&
			settingsKey === builtWithSettings &&
			loaded.length === builtFrom.length &&
			loaded.every(({ plugin }, index) => plugin === builtFrom[index]);
		if (!isUnchanged) {
			newest = build(loaded, listed, settingsById);
			builtFrom = loaded.map(({ plugin }) => plugin);
			builtWithSettings = settingsKey;
		}
	}

	/**
	 * Starts reading at once. It does so outside any run, or whatever outlives
	 * the refresh, such as a load that hangs or a timer of a plugin's, would
	 * hold on to the snapshot of the run that happened to ask for it.
	 */
	function start(): Promise<void> {
		const ended = (): void => {
			if (following === undefined) {
				running = undefined;
			}
		};
		// An update handles every failure but the log's own, which has nowhere to be reported.
		running = runs.run(undefined, () => update().then(ended, ended));
		return running;
	}

	function refresh(): Promise<void> {
		if (running === undefined) {
			return start();
		}
		// The one that is running may have read already, so it may miss a change this call must see.
		following ??= running.then(() => {
			following = undefined;
			return start();
		});
		return following;
	}

	/** The run this is called in, unless it has ended: what it left behind is in no run. */
	function currentRun(): Run<Parts> | undefined {
		const run = runs.getStore();
		return run?.snapshot === undefined ? undefined : run;
	}

	function current(): PluginSnapshot<Parts> {
		return runs.getStore()?.snapshot ?? newest;
	}

	function run<Result>(work: () => Result): Result {
		if (currentRun() !== undefined) {
			return work();
		}
		const started: Run<Parts> = { snapshot: newest };
		const result = runs.run(started, work);
		if (!types.isPromise(result)) {
			return result;
		}
		// The caller gets the promise that follows, so a failure nobody handles is still reported as one.
		return result.finally(() => {
			started.snapshot = undefined;
		}) as Result;
	}

	async function catchUp(): Promise<void> {
		await refresh();
		const caughtUp = currentRun();
		if (caughtUp !== undefined) {
			caughtUp.snapshot = newest;
		}
	}

	return {
		current,
		refresh,
		run,
		catchUp,
		registry: delegatingRegistry(() => current().registry),
		facade: (select) => delegatingFacade(() => select(current().parts)),
	};
}
