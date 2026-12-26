import { createHash } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { satisfies } from "semver";
import { plugins, pluginVersions, questions, type schema, touchUpdatedAt } from "@engageed/db";
import { readArchive, signedText, verifyArchive } from "@engageed/plugin-archive";
import { loadServerPlugin } from "@engageed/plugin-archive/load";
import { type ActiveVersion, loadStoredPlugin, PLUGIN_LOAD_TIMEOUT_MS, type StoredPlugin } from "@engageed/plugin-host";
import { PLUGIN_API_VERSION, PluginRegistryError } from "@engageed/plugin-sdk";
import { createServerRegistry, type ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import { PLUGINS } from "@engageed/plugins";
import { PLUGINS_CHANGED_CHANNEL, type PluginsChangedMessage } from "@engageed/shared";
import type { Config } from "../config";
import { buildQuestionTypes } from "../plugins";
import { driverError, queryFailure, UNIQUE_VIOLATION } from "./pg-errors";
import { inUse } from "./questions";

/** Why a plugin cannot be installed or changed, for reasons the archive and its code cannot know. */
export type PluginInstallErrorCode =
	/** `PLUGIN_TRUSTED_KEYS` is empty, so no archive can be trusted. */
	| "no_trusted_keys"
	/** The id is a bundled plugin's. */
	| "bundled_plugin"
	/** The manifest's `requires` leaves out the plugin contract version this EngageEd implements. */
	| "unsupported_contract"
	/** The version's server code does not finish loading. */
	| "load_timeout"
	/** The version is installed already, from other files. */
	| "different_files"
	/** The version's `contentVersion` is lower than the active version's. */
	| "older_content"
	/** The active version cannot be loaded, so its `contentVersion` cannot be compared. */
	| "active_version_unreadable"
	/** The plugin's checker cannot be made. */
	| "checker_failed"
	/** A question of the plugin's type is on screen in a live session. */
	| "on_screen"
	/** No installed plugin has the id. */
	| "not_installed"
	/** Only a disabled plugin can be removed. */
	| "still_enabled"
	/** Other changes to the plugins kept overtaking this one. */
	| "overtaken";

/** The message is one sentence for the admin. It repeats nothing of the archive but its id and version. */
export class PluginInstallError extends Error {
	readonly code: PluginInstallErrorCode;

	constructor(code: PluginInstallErrorCode, message: string) {
		super(message);
		this.name = "PluginInstallError";
		this.code = code;
	}
}

/**
 * What became of telling the running processes about a change. `failed` does
 * not undo the change: they find it at their next periodic check.
 */
export type Announcement = "sent" | "failed" | "not_needed";

export type InstallResult = {
	id: string;
	version: string;
	/** `replaced` means another version was active before; `unchanged` means these files already were. */
	outcome: "installed" | "replaced" | "unchanged";
	announcement: Announcement;
};

export type ChangeResult = {
	/** False when the plugin was already so. */
	changed: boolean;
	announcement: Announcement;
};

export type InstalledPluginStatus = {
	id: string;
	/** The active version. */
	version: string;
	enabled: boolean;
};

/** The plugins installed while EngageEd runs (ADR-016). Only an admin's command changes them. */
export type InstalledPluginStore = {
	/**
	 * Installs an archive's version and makes it the active one. Throws
	 * `PluginArchiveError`, `PluginLoadError`, `PluginRegistryError` or
	 * `PluginInstallError`, having written and announced nothing.
	 */
	install(archive: Uint8Array): Promise<InstallResult>;
	/** Every installed plugin, the one installed first at the front. */
	list(): Promise<InstalledPluginStatus[]>;
	enable(id: string): Promise<ChangeResult>;
	disable(id: string): Promise<ChangeResult>;
	/** Deletes a disabled plugin and all its versions. Its questions stay stored, and are unavailable. */
	remove(id: string): Promise<ChangeResult>;
};

export type InstalledPluginStoreOptions = {
	/** The trusted keys, and what the trial checker facades are configured with. */
	config: Config;
	/** Where changes are announced: a Valkey connection. */
	redis: { publish(channel: string, message: string): Promise<unknown> };
	/** The plugins in the build; `PLUGINS` when left out. */
	bundled?: readonly ServerQuestionPlugin[];
};

const STORE = "installed-plugins";

/** How many times a change is decided afresh when other changes overtake it, before the admin is asked to run it again. */
const CHANGE_ATTEMPTS = 5;

/** What Postgres refuses a transaction with when another one overtook it: running it again may succeed. */
const OVERTAKEN_CODES: readonly unknown[] = ["40001", "40P01", UNIQUE_VIOLATION];

type Database = NodePgDatabase<typeof schema>;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** The installed plugins are no longer the ones a new version was tried beside. */
class StaleTrialError extends Error {}

/** A new version whose archive has been verified and whose server code has been run. */
type Candidate = ActiveVersion & { plugin: ServerQuestionPlugin };

const activeVersionColumns = {
	id: plugins.id,
	version: plugins.activeVersion,
	signedTextSha256: pluginVersions.signedTextSha256,
};

const isActiveVersion = and(eq(pluginVersions.pluginId, plugins.id), eq(pluginVersions.version, plugins.activeVersion));

function isOvertaken(error: unknown): boolean {
	return error instanceof StaleTrialError || OVERTAKEN_CODES.includes(driverError(error).code);
}

function areSameVersions(some: readonly ActiveVersion[], others: readonly ActiveVersion[]): boolean {
	return (
		some.length === others.length &&
		some.every(
			({ id, version, signedTextSha256 }, index) =>
				id === others[index].id && version === others[index].version && signedTextSha256 === others[index].signedTextSha256,
		)
	);
}

/** Throws while a question of the plugin's type is on screen. A guard for the admin, not a lock (ADR-016). */
async function refuseWhileOnScreen(transaction: Transaction, id: string, action: string): Promise<void> {
	const [onScreen] = await transaction
		.select({ id: questions.id })
		.from(questions)
		.where(and(eq(questions.type, id), inUse))
		.limit(1);
	if (onScreen !== undefined) {
		throw new PluginInstallError(
			"on_screen",
			`A question of the plugin ${id} is on screen in a live session, so it cannot be ${action} now. Try again once the question is off screen.`,
		);
	}
}

/** Whether an installed plugin is enabled. Throws when no installed plugin has the id. */
async function readEnabled(transaction: Transaction, id: string): Promise<boolean> {
	const [row] = await transaction.select({ enabled: plugins.enabled }).from(plugins).where(eq(plugins.id, id));
	if (row === undefined) {
		throw new PluginInstallError("not_installed", `No installed plugin has the id "${id}".`);
	}
	return row.enabled;
}

/**
 * What a plugin's code loads as, or undefined when it has not finished
 * within the time a running process gives it. The timer also keeps the
 * command alive meanwhile: code that waits for nothing would otherwise let
 * it end without a word.
 */
async function withinLoadLimit<Loaded>(loading: Promise<Loaded>): Promise<Loaded | undefined> {
	let timer: NodeJS.Timeout | undefined;
	const limit = new Promise<undefined>((settle) => {
		timer = setTimeout(() => settle(undefined), PLUGIN_LOAD_TIMEOUT_MS);
	});
	try {
		return await Promise.race([loading, limit]);
	} finally {
		clearTimeout(timer);
	}
}

export function createInstalledPluginStore(
	db: Database,
	{ config, redis, bundled = PLUGINS }: InstalledPluginStoreOptions,
): InstalledPluginStore {
	const trustedKeys = config.pluginTrustedKeys;

	/**
	 * Runs a change from its first read to its commit, and all of it again when
	 * another change overtook it, so nothing decided earlier is carried over.
	 */
	async function change<Result>(operation: string, decideAndWrite: () => Promise<Result>): Promise<Result> {
		for (let attempt = 1; attempt <= CHANGE_ATTEMPTS; attempt += 1) {
			try {
				return await decideAndWrite();
			} catch (error) {
				if (error instanceof PluginInstallError || error instanceof PluginRegistryError) {
					throw error;
				}
				if (!isOvertaken(error)) {
					throw queryFailure(STORE, operation, error);
				}
			}
		}
		throw new PluginInstallError(
			"overtaken",
			"Other changes to the plugins kept overtaking this one, so it changed nothing. Run the command again.",
		);
	}

	/** Serializable, so of two transactions that each read what the other writes, Postgres lets one commit. */
	function transact<Result>(work: (transaction: Transaction) => Promise<Result>): Promise<Result> {
		return db.transaction(work, { isolationLevel: "serializable" });
	}

	/** Tells the running processes about a change that is committed. */
	async function announce(pluginId: string): Promise<Announcement> {
		const message: PluginsChangedMessage = { pluginId };
		try {
			await redis.publish(PLUGINS_CHANGED_CHANNEL, JSON.stringify(message));
			return "sent";
		} catch {
			return "failed";
		}
	}

	/** Reads, verifies and runs a new archive, as far as it can be judged without the other plugins. */
	async function readCandidate(bytes: Uint8Array): Promise<Candidate> {
		if (trustedKeys.length === 0) {
			throw new PluginInstallError(
				"no_trusted_keys",
				"No publisher's key is trusted, so no plugin can be installed. List the publisher's key in PLUGIN_TRUSTED_KEYS first.",
			);
		}
		const archive = await readArchive(bytes);
		verifyArchive(archive, trustedKeys);
		const { id, version, requires } = archive.manifest;
		if (bundled.some(({ manifest }) => manifest.id === id)) {
			throw new PluginInstallError("bundled_plugin", `The plugin ${id} is part of EngageEd, so it cannot be installed over.`);
		}
		// The registry checks this too, but only once the code has run.
		if (!satisfies(PLUGIN_API_VERSION, requires)) {
			throw new PluginInstallError(
				"unsupported_contract",
				`The plugin ${id} needs plugin contract version "${requires}", but this EngageEd implements version ${PLUGIN_API_VERSION}.`,
			);
		}
		const plugin = await withinLoadLimit(loadServerPlugin(archive, trustedKeys));
		if (plugin === undefined) {
			throw new PluginInstallError(
				"load_timeout",
				`The server code of ${id} did not finish loading within ${PLUGIN_LOAD_TIMEOUT_MS / 1000} seconds.`,
			);
		}
		const signedTextSha256 = createHash("sha256").update(signedText(archive.files)).digest("hex");
		return { id, version, signedTextSha256, plugin };
	}

	/**
	 * Throws unless a new version fits beside the bundled plugins and every
	 * installed one that would itself run, and can take over from its active
	 * version. An installed plugin that would not run is left out, as every
	 * process leaves it out.
	 */
	async function tryBeside(stored: readonly StoredPlugin[], { id, plugin }: Candidate): Promise<void> {
		let beside = bundled;
		let active: ServerQuestionPlugin | undefined;
		// Side by side, so several that never finish loading cost the time limit once.
		const loads = await Promise.all(stored.map((other) => withinLoadLimit(loadStoredPlugin(other, trustedKeys))));
		for (const [index, other] of stored.entries()) {
			const load = loads[index];
			const loaded = load?.status === "loaded" ? load.plugin : undefined;
			if (other.id === id) {
				if (loaded === undefined) {
					throw new PluginInstallError(
						"active_version_unreadable",
						`The active version of ${id}, ${other.version}, cannot be loaded, so nobody can tell whether another version reads what it stored. Trust the key that signed it again, or remove the plugin first.`,
					);
				}
				active = loaded;
			} else if (loaded !== undefined && registryRefusal([...beside, loaded]) === undefined) {
				beside = [...beside, loaded];
			}
		}
		const refusal = registryRefusal([...beside, plugin]);
		if (refusal !== undefined) {
			throw refusal instanceof PluginRegistryError
				? refusal
				: new PluginRegistryError(`The question type plugin ${id} cannot be installed: its parts cannot be read.`, id);
		}
		if (active !== undefined && plugin.shared.contentVersion < active.shared.contentVersion) {
			throw new PluginInstallError(
				"older_content",
				`This version of ${id} reads content up to version ${plugin.shared.contentVersion}, but the active one stores version ${active.shared.contentVersion}.`,
			);
		}
		tryChecker(id, plugin);
	}

	/** What the registry refuses a list of plugins with, or undefined when it takes them. */
	function registryRefusal(candidates: readonly ServerQuestionPlugin[]): unknown {
		try {
			createServerRegistry(candidates);
			return undefined;
		} catch (error) {
			return error ?? new Error();
		}
	}

	/** Throws unless both checker facades can be made with the plugin. Another installed plugin's settings are not its concern. */
	function tryChecker(id: string, plugin: ServerQuestionPlugin): void {
		try {
			buildQuestionTypes([...bundled, plugin], config);
		} catch (error) {
			if (error instanceof PluginRegistryError) {
				throw error;
			}
			// What it threw is the plugin's own words, so it goes no further.
			throw new PluginInstallError("checker_failed", `The checker of the plugin ${id} cannot be made.`);
		}
	}

	/** Makes a tried version the active one, provided it was tried beside exactly the plugins that are installed now. */
	async function activate(
		transaction: Transaction,
		{ id, version, signedTextSha256 }: Candidate,
		archive: Uint8Array,
		triedBeside: readonly ActiveVersion[],
	): Promise<InstallResult["outcome"]> {
		const installed = await transaction
			.select(activeVersionColumns)
			.from(plugins)
			.innerJoin(pluginVersions, isActiveVersion)
			.orderBy(asc(plugins.id));
		if (!areSameVersions(installed, triedBeside)) {
			throw new StaleTrialError();
		}
		const [sameVersion] = await transaction
			.select({ signedTextSha256: pluginVersions.signedTextSha256 })
			.from(pluginVersions)
			.where(and(eq(pluginVersions.pluginId, id), eq(pluginVersions.version, version)));
		if (sameVersion !== undefined && sameVersion.signedTextSha256 !== signedTextSha256) {
			throw new PluginInstallError(
				"different_files",
				`Version ${version} of ${id} is installed already, from other files. Changed files need a new version.`,
			);
		}
		const active = installed.find((other) => other.id === id);
		if (active?.version === version) {
			return "unchanged";
		}
		if (active === undefined) {
			await transaction.insert(plugins).values({ id, activeVersion: version });
		} else {
			await refuseWhileOnScreen(transaction, id, "replaced");
			await transaction
				.update(plugins)
				.set({ activeVersion: version, updatedAt: touchUpdatedAt(plugins) })
				.where(eq(plugins.id, id));
		}
		if (sameVersion === undefined) {
			await transaction.insert(pluginVersions).values({ pluginId: id, version, archive, signedTextSha256 });
		}
		return active === undefined ? "installed" : "replaced";
	}

	async function setEnabled(id: string, enabled: boolean): Promise<ChangeResult> {
		const changed = await change(enabled ? "enable" : "disable", () =>
			transact(async (transaction) => {
				if ((await readEnabled(transaction, id)) === enabled) {
					return false;
				}
				if (!enabled) {
					await refuseWhileOnScreen(transaction, id, "disabled");
				}
				await transaction.update(plugins).set({ enabled, updatedAt: touchUpdatedAt(plugins) }).where(eq(plugins.id, id));
				return true;
			}),
		);
		return { changed, announcement: changed ? await announce(id) : "not_needed" };
	}

	return {
		async install(archive) {
			const candidate = await readCandidate(archive);
			const { id, version } = candidate;
			const outcome = await change("install", async () => {
				const stored = await db
					.select({ ...activeVersionColumns, archive: pluginVersions.archive })
					.from(plugins)
					.innerJoin(pluginVersions, isActiveVersion)
					.orderBy(asc(plugins.id));
				await tryBeside(stored, candidate);
				return transact((transaction) => activate(transaction, candidate, archive, stored));
			});
			return { id, version, outcome, announcement: outcome === "unchanged" ? "not_needed" : await announce(id) };
		},

		async list() {
			try {
				return await db
					.select({ id: plugins.id, version: plugins.activeVersion, enabled: plugins.enabled })
					.from(plugins)
					.orderBy(asc(plugins.createdAt), asc(plugins.id));
			} catch (error) {
				throw queryFailure(STORE, "list", error);
			}
		},

		enable: (id) => setEnabled(id, true),
		disable: (id) => setEnabled(id, false),

		async remove(id) {
			await change("remove", () =>
				transact(async (transaction) => {
					if (await readEnabled(transaction, id)) {
						throw new PluginInstallError("still_enabled", `The plugin ${id} is enabled, so disable it before removing it.`);
					}
					await refuseWhileOnScreen(transaction, id, "removed");
					// Its versions go with it.
					await transaction.delete(plugins).where(eq(plugins.id, id));
				}),
			);
			return { changed: true, announcement: await announce(id) };
		},
	};
}
