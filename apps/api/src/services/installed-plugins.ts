import { createHash } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { satisfies } from "semver";
import { plugins, pluginVersions, questions, type schema, touchUpdatedAt } from "@engageed/db";
import { readArchive, signedText, verifyArchive } from "@engageed/plugin-archive";
import { loadServerPlugin } from "@engageed/plugin-archive/load";
import {
	type ActiveVersion,
	callPlugin,
	checkerConfigFor,
	disallowedCheckerSetting,
	loadStoredPlugin,
	PLUGIN_LOAD_TIMEOUT_MS,
	type StoredPlugin,
} from "@engageed/plugin-host";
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
	/** A checker setting's key is not one the plugin's checker options declare, or the plugin has no checker. */
	| "unknown_checker_setting"
	/** A checker setting is a URL, or a host and port, whose host `PLUGIN_CHECKER_HOSTS` does not list. */
	| "checker_host_not_allowed"
	/** A checker setting is a URL that is not http or https. */
	| "checker_scheme_not_allowed"
	/** The plugin's checker options refuse the value of a checker setting. */
	| "invalid_checker_setting"
	/** The version is installed already from the same files, with other checker settings, which only `configure` changes. */
	| "checker_settings_differ"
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

/** A plugin's checker settings, by the keys its options declare. A value may be a secret, so none is ever printed or logged. */
export type CheckerSettings = Readonly<Record<string, string>>;

export type InstallOptions = {
	/**
	 * Replaces the plugin's stored checker settings. Left out, a plugin new to
	 * this install has none and an upgrade keeps those it had. Other settings
	 * for the active version's own files are refused: `configure` changes them.
	 */
	checkerSettings?: CheckerSettings;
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
	install(archive: Uint8Array, options?: InstallOptions): Promise<InstallResult>;
	/** Every installed plugin, the one installed first at the front. */
	list(): Promise<InstalledPluginStatus[]>;
	enable(id: string): Promise<ChangeResult>;
	disable(id: string): Promise<ChangeResult>;
	/** Deletes a disabled plugin and all its versions. Its questions stay stored, and are unavailable. */
	remove(id: string): Promise<ChangeResult>;
	/**
	 * Replaces an installed plugin's checker settings with exactly these,
	 * leaving its version and whether it is enabled as they were. Throws
	 * `PluginInstallError` or `PluginRegistryError`, having written and
	 * announced nothing.
	 */
	configure(id: string, checkerSettings: CheckerSettings): Promise<ChangeResult>;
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

/** The installed plugins, or a plugin's stored settings, are no longer the ones a change was tried with. */
class StaleTrialError extends Error {}

/** A new version whose archive has been verified and whose server code has been run. */
type Candidate = ActiveVersion & { plugin: ServerQuestionPlugin };

const activeVersionColumns = {
	id: plugins.id,
	version: plugins.activeVersion,
	signedTextSha256: pluginVersions.signedTextSha256,
};

const isActiveVersion = and(eq(pluginVersions.pluginId, plugins.id), eq(pluginVersions.version, plugins.activeVersion));

/** Whether two plugins' settings hold the same values under the same keys, in whatever order. */
function areSameSettings(some: CheckerSettings, others: CheckerSettings): boolean {
	const keys = Object.keys(some);
	return keys.length === Object.keys(others).length && keys.every((key) => Object.prototype.hasOwnProperty.call(others, key) && some[key] === others[key]);
}

/** The keys a plugin's checker options declare, as the keys of a zod object's shape; none for any other schema. */
function declaredKeysOf(plugin: ServerQuestionPlugin): string[] {
	try {
		const shape: unknown = (plugin.checked?.options as { shape?: unknown } | undefined)?.shape;
		return typeof shape === "object" && shape !== null ? Object.keys(shape) : [];
	} catch {
		// What a plugin's own getter throws goes no further.
		return [];
	}
}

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
		throw notInstalled(id);
	}
	return row.enabled;
}

function notInstalled(id: string): PluginInstallError {
	return new PluginInstallError("not_installed", `No installed plugin has the id "${id}".`);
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
	async function tryBeside(stored: readonly StoredPlugin[], { id, plugin }: Candidate, checkerSettings: CheckerSettings): Promise<void> {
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
		tryChecker(id, plugin, checkerSettings);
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

	/**
	 * Throws unless the settings are ones the plugin's checker declares, with
	 * every URL's host allowed. The message names the key, never the value.
	 */
	function checkSettings(id: string, plugin: ServerQuestionPlugin, checkerSettings: CheckerSettings, kept: boolean): void {
		const declared = declaredKeysOf(plugin);
		const unknown = Object.keys(checkerSettings).find((key) => !declared.includes(key));
		if (unknown !== undefined) {
			const reason =
				plugin.checked === undefined
					? `The plugin ${id} has no checker, so it takes no checker setting, such as ${unknown}.`
					: `The checker of the plugin ${id} declares no setting ${unknown}.`;
			throw new PluginInstallError(
				"unknown_checker_setting",
				kept ? `${reason.slice(0, -1)}, which its stored settings hold. Give this version settings it declares.` : reason,
			);
		}
		const disallowed = disallowedCheckerSetting(checkerSettings, config.pluginCheckerHosts);
		if (disallowed?.reason === "host") {
			throw new PluginInstallError(
				"checker_host_not_allowed",
				`The checker setting ${disallowed.key} of the plugin ${id} names a host that PLUGIN_CHECKER_HOSTS does not list. Add the host to PLUGIN_CHECKER_HOSTS on every API replica and worker first.`,
			);
		}
		if (disallowed?.reason === "scheme") {
			throw new PluginInstallError(
				"checker_scheme_not_allowed",
				`The checker setting ${disallowed.key} of the plugin ${id} is a URL that is not http or https, which no checker setting may be.`,
			);
		}
	}

	/** Throws unless both checker facades can be made with the plugin and its settings. Another installed plugin's settings are not its concern. */
	function tryChecker(id: string, plugin: ServerQuestionPlugin, checkerSettings: CheckerSettings): void {
		try {
			buildQuestionTypes([...bundled, plugin], config, undefined, { [plugin.type]: checkerSettings });
		} catch (error) {
			if (error instanceof PluginRegistryError) {
				throw refusedSettings(id, plugin, checkerSettings) ?? error;
			}
			// What it threw is the plugin's own words, so it goes no further.
			throw new PluginInstallError("checker_failed", `The checker of the plugin ${id} cannot be made.`);
		}
	}

	/**
	 * When the plugin's options refuse a setting the admin gave, a refusal
	 * naming each such setting by its key, as the admin gave it, and any of the
	 * process's CHECKER_ variables they refuse too by its name; otherwise
	 * undefined. It never repeats a value.
	 */
	function refusedSettings(id: string, plugin: ServerQuestionPlugin, checkerSettings: CheckerSettings): PluginInstallError | undefined {
		const checked = plugin.checked;
		if (checked === undefined) {
			return undefined;
		}
		let refusedKeys: PropertyKey[];
		try {
			const registry = createServerRegistry([...bundled, plugin]);
			const options = checkerConfigFor(registry, config, { [plugin.type]: checkerSettings })[plugin.type];
			const parsed = callPlugin(plugin.type, "reading its checker settings", () => checked.options.safeParse(options));
			if (parsed.success) {
				return undefined;
			}
			refusedKeys = [...new Set(parsed.error.issues.map((issue) => issue.path[0]))];
		} catch {
			return undefined;
		}
		const givenKeys = Object.keys(checkerSettings);
		const settings = refusedKeys.filter((key): key is string => typeof key === "string" && givenKeys.includes(key));
		if (settings.length === 0) {
			return undefined;
		}
		const variables = refusedKeys
			.filter((key) => !settings.some((setting) => setting === key))
			.map((key) => (typeof key === "string" ? `CHECKER_${checked.envName}_${key}` : `CHECKER_${checked.envName}_*`));
		const named = `${settings.length === 1 ? "setting" : "settings"} ${settings.join(", ")}`;
		const alsoVariables = variables.length === 0 ? "" : ` It refuses ${variables.join(", ")} too.`;
		return new PluginInstallError(
			"invalid_checker_setting",
			`The checker of the plugin ${id} does not take the value given for its ${named}.${alsoVariables}`,
		);
	}

	/** Makes a tried version the active one, provided it was tried beside exactly the plugins that are installed now. */
	async function activate(
		transaction: Transaction,
		{ id, version, signedTextSha256 }: Candidate,
		archive: Uint8Array,
		triedBeside: readonly ActiveVersion[],
		{ checkerSettings, given }: { checkerSettings: CheckerSettings; given: boolean },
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
		if (active === undefined) {
			await transaction.insert(plugins).values({ id, activeVersion: version, checkerSettings });
		} else {
			const stored = await readCheckerSettings(transaction, id);
			// Kept settings were checked against this version as they were read.
			if (!given && !areSameSettings(stored, checkerSettings)) {
				throw new StaleTrialError();
			}
			if (active.version === version) {
				if (!areSameSettings(stored, checkerSettings)) {
					throw new PluginInstallError(
						"checker_settings_differ",
						`${id} ${version} is installed already, from the same files, with other checker settings. To change them, run this command with: configure ${id} --checker KEY=value.`,
					);
				}
				return "unchanged";
			}
			await refuseWhileOnScreen(transaction, id, "replaced");
			await transaction
				.update(plugins)
				.set({ activeVersion: version, checkerSettings, updatedAt: touchUpdatedAt(plugins) })
				.where(eq(plugins.id, id));
			if (sameVersion === undefined) {
				await transaction.insert(pluginVersions).values({ pluginId: id, version, archive, signedTextSha256 });
			}
			return "replaced";
		}
		if (sameVersion === undefined) {
			await transaction.insert(pluginVersions).values({ pluginId: id, version, archive, signedTextSha256 });
		}
		return "installed";
	}

	/** An installed plugin's stored checker settings. */
	async function readCheckerSettings(transaction: Transaction, id: string): Promise<CheckerSettings> {
		const [row] = await transaction.select({ checkerSettings: plugins.checkerSettings }).from(plugins).where(eq(plugins.id, id));
		return row?.checkerSettings ?? {};
	}

	async function writeCheckerSettings(transaction: Transaction, id: string, checkerSettings: CheckerSettings): Promise<void> {
		await transaction.update(plugins).set({ checkerSettings, updatedAt: touchUpdatedAt(plugins) }).where(eq(plugins.id, id));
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
		async install(archive, { checkerSettings: given } = {}) {
			const candidate = await readCandidate(archive);
			const { id, version } = candidate;
			const outcome = await change("install", async () => {
				const stored = await db
					.select({ ...activeVersionColumns, archive: pluginVersions.archive, checkerSettings: plugins.checkerSettings })
					.from(plugins)
					.innerJoin(pluginVersions, isActiveVersion)
					.orderBy(asc(plugins.id));
				const checkerSettings = given ?? stored.find((other) => other.id === id)?.checkerSettings ?? {};
				checkSettings(id, candidate.plugin, checkerSettings, given === undefined);
				await tryBeside(stored, candidate, checkerSettings);
				return transact((transaction) =>
					activate(transaction, candidate, archive, stored, { checkerSettings, given: given !== undefined }),
				);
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

		async configure(id, checkerSettings) {
			const changed = await change("configure", async () => {
				const [active] = await db
					.select({ ...activeVersionColumns, archive: pluginVersions.archive })
					.from(plugins)
					.innerJoin(pluginVersions, isActiveVersion)
					.where(eq(plugins.id, id));
				if (active === undefined) {
					throw notInstalled(id);
				}
				const load = await withinLoadLimit(loadStoredPlugin(active, trustedKeys));
				if (load?.status !== "loaded") {
					throw new PluginInstallError(
						"active_version_unreadable",
						`The active version of ${id}, ${active.version}, cannot be loaded, so nobody can tell which settings its checker takes. Trust the key that signed it again, or install another version.`,
					);
				}
				checkSettings(id, load.plugin, checkerSettings, false);
				tryChecker(id, load.plugin, checkerSettings);
				return transact(async (transaction) => {
					const [now] = await transaction
						.select({ ...activeVersionColumns, checkerSettings: plugins.checkerSettings })
						.from(plugins)
						.innerJoin(pluginVersions, isActiveVersion)
						.where(eq(plugins.id, id));
					if (now === undefined) {
						throw notInstalled(id);
					}
					if (!areSameVersions([now], [active])) {
						throw new StaleTrialError();
					}
					if (areSameSettings(now.checkerSettings, checkerSettings)) {
						return false;
					}
					await writeCheckerSettings(transaction, id, checkerSettings);
					return true;
				});
			});
			return { changed, announcement: changed ? await announce(id) : "not_needed" };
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
