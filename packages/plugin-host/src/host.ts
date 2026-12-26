import type { CheckerFacade } from "@engageed/checkers";
import type { TrustedKey } from "@engageed/plugin-archive";
import type { ServerQuestionPlugin, ServerRegistry } from "@engageed/plugin-sdk/server";
import type { InstalledPluginSource } from "./installed-plugins.js";

/** How long one plugin may take to load before it is left out. Plugins load side by side, so several slow ones cost this once. */
export const PLUGIN_LOAD_TIMEOUT_MS = 10_000;

/** How long a plugin that failed to load is left alone before it is tried again. */
export const PLUGIN_LOAD_RETRY_MS = 5 * 60_000;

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
}

export interface PluginHostOptions<Parts> {
	/** The plugins in the build, which are in every snapshot, ahead of any installed one. */
	bundled: readonly ServerQuestionPlugin[];
	source: InstalledPluginSource;
	trustedKeys: readonly TrustedKey[];
	/**
	 * Builds the app's own parts, its checker facades, from a registry. It
	 * throws when a plugin's checker cannot be made. It is also called to try
	 * a plugin, so it must do nothing but build.
	 */
	buildParts: (registry: ServerRegistry) => Parts;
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

/**
 * Makes a host that holds the bundled plugins alone until its first refresh.
 * Throws when they cannot be built, which stops the process.
 */
export function createPluginHost<Parts>(_options: PluginHostOptions<Parts>): PluginHost<Parts> {
	throw new Error("The plugin host is not implemented yet.");
}
