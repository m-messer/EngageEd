import { createReadStream } from "node:fs";
import { DEFAULT_MAX_UNPACKED_BYTES, PluginArchiveError } from "@engageed/plugin-archive";
import { PluginLoadError } from "@engageed/plugin-archive/load";
import { hasBidiControls, hasControlCharacters, PluginRegistryError } from "@engageed/plugin-sdk";
import { type Config, loadConfig } from "./config";
import { describeErrorForLog } from "./middleware/errors";
import { DependencyUnavailableError } from "./services/errors";
import {
	type Announcement,
	type CheckerSettings,
	createInstalledPluginStore,
	type InstalledPluginStore,
	type InstallResult,
	PluginInstallError,
} from "./services/installed-plugins";
import { createPostgres } from "./services/postgres";
import { createRequestRedisConnection } from "./services/redis";

/*
 * The command an admin installs and changes plugins with (ADR-016), run
 * beside a replica with its configuration: `node dist/plugins.js`. It prints
 * what it did on standard output, or one sentence on standard error.
 */

const USAGE =
	"Usage: node dist/plugins.js install <file, or - for standard input> [--checker KEY=value ...] | configure <id> [--checker KEY=value ...] | list | enable <id> | disable <id> | remove <id>. configure replaces the checker's settings with those it is given, or clears them when given none.";

const MEBIBYTE = 1024 * 1024;

/** An archive over this size would unpack to more than an archive may. */
const MAX_ARCHIVE_BYTES = DEFAULT_MAX_UNPACKED_BYTES;

/** The command was used wrongly, or cannot start on what it was asked. The message is a sentence for the admin. */
class CommandError extends Error {}

/** Every error whose message is written for the admin and repeats nothing it should not. */
const ERRORS_FOR_THE_ADMIN = [CommandError, PluginArchiveError, PluginInstallError, PluginLoadError, PluginRegistryError];

type Command = {
	/** Whether the command takes a file or an id. */
	takesOperand: boolean;
	/** Whether the command takes checker settings, `--checker KEY=value`. */
	takesSettings: boolean;
	/** The settings are undefined when none were given. */
	run(store: InstalledPluginStore, operand: string, checkerSettings: CheckerSettings | undefined): Promise<string>;
};

const COMMANDS: ReadonlyMap<string, Command> = new Map([
	["install", { takesOperand: true, takesSettings: true, run: install }],
	["configure", { takesOperand: true, takesSettings: true, run: configure }],
	["list", { takesOperand: false, takesSettings: false, run: list }],
	["enable", { takesOperand: true, takesSettings: false, run: enable }],
	["disable", { takesOperand: true, takesSettings: false, run: disable }],
	["remove", { takesOperand: true, takesSettings: false, run: remove }],
]);

const CHECKER_FLAG = "--checker";

/** What the command was asked: its name, its file or id, and the checker settings when any were given. */
type CommandArguments = { name: string; operands: string[]; checkerSettings: CheckerSettings | undefined };

/**
 * Reads the arguments. A setting may come before or after the file or id,
 * and its value runs from the first equals sign to the end, so it may hold
 * more. A refusal names a key at most, never a value, which may be a secret.
 */
export function parseArguments(commandArguments: readonly string[]): CommandArguments {
	const [name = "", ...rest] = commandArguments;
	const operands: string[] = [];
	let settings: Map<string, string> | undefined;
	for (let index = 0; index < rest.length; index += 1) {
		if (rest[index] !== CHECKER_FLAG) {
			operands.push(rest[index]);
			continue;
		}
		index += 1;
		if (index >= rest.length) {
			throw new CommandError(`${CHECKER_FLAG} needs a setting after it, written KEY=value.`);
		}
		const pair = rest[index];
		const equals = pair.indexOf("=");
		if (equals <= 0) {
			throw new CommandError("A checker setting is written KEY=value, with its key before the first equals sign, and one given is not.");
		}
		const key = pair.slice(0, equals);
		const value = pair.slice(equals + 1);
		if (value === "") {
			throw new CommandError(`The checker setting ${key} has no value. Leave out a setting that should have none.`);
		}
		settings ??= new Map();
		if (settings.has(key)) {
			throw new CommandError(`The checker setting ${key} is given twice. Give each key once.`);
		}
		settings.set(key, value);
	}
	return { name, operands, checkerSettings: settings === undefined ? undefined : Object.fromEntries(settings) };
}

async function install(store: InstalledPluginStore, file: string, checkerSettings: CheckerSettings | undefined): Promise<string> {
	const result = await store.install(await readBytes(file), checkerSettings === undefined ? {} : { checkerSettings });
	const installed = (await store.list()).find(({ id }) => id === result.id);
	return describeInstall(result, installed?.enabled ?? false);
}

async function configure(store: InstalledPluginStore, id: string, checkerSettings: CheckerSettings | undefined): Promise<string> {
	const { changed, announcement } = await store.configure(id, checkerSettings ?? {});
	return changed
		? `Changed the checker settings of ${id}. ${describeSpread(announcement)}`
		: `The checker settings of ${id} are those already. Nothing changed.`;
}

async function list(store: InstalledPluginStore): Promise<string> {
	const installed = await store.list();
	if (installed.length === 0) {
		return "No plugins are installed.";
	}
	return installed.map(({ id, version, enabled }) => `${id} ${version} ${enabled ? "enabled" : "disabled"}`).join("\n");
}

async function enable(store: InstalledPluginStore, id: string): Promise<string> {
	const { changed, announcement } = await store.enable(id);
	return changed ? `Enabled ${id}. ${describeSpread(announcement)}` : `${id} is enabled already. Nothing changed.`;
}

async function disable(store: InstalledPluginStore, id: string): Promise<string> {
	const { changed, announcement } = await store.disable(id);
	return changed
		? `Disabled ${id}. Its questions are kept, and are unavailable until it is enabled. ${describeSpread(announcement)}`
		: `${id} is disabled already. Nothing changed.`;
}

async function remove(store: InstalledPluginStore, id: string): Promise<string> {
	const { announcement } = await store.remove(id);
	return `Removed ${id} and all its versions. Its questions are kept, and are unavailable unless it is installed again. ${describeSpread(announcement)}`;
}

/** What an admin needs to know after an install. */
export function describeInstall({ id, version, outcome, announcement }: InstallResult, enabled: boolean): string {
	const state = enabled ? "It is enabled." : `It is disabled; to turn it on, run this command with: enable ${id}`;
	if (outcome === "unchanged") {
		return [`${id} ${version} is already installed, from the same files. Nothing changed.`, state].join("\n");
	}
	return [`Installed ${id} ${version}, which is now the active version.`, state, describeSpread(announcement)].join("\n");
}

/** When the running processes and open pages have a change. */
function describeSpread(announcement: Announcement): string {
	return announcement === "failed"
		? "Valkey did not answer, so running processes pick this up within 30 seconds, and open pages after them, without a restart."
		: "Running processes and open pages pick this up without a restart.";
}

/** Reads an archive from a file, or from standard input, stopping once it is too large to be one. */
async function readBytes(file: string): Promise<Uint8Array> {
	const source = file === "-" ? process.stdin : createReadStream(file);
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for await (const chunk of source) {
			chunks.push(chunk as Uint8Array);
			size += (chunk as Uint8Array).length;
			if (size > MAX_ARCHIVE_BYTES) {
				break;
			}
		}
	} catch {
		throw new CommandError(file === "-" ? "Cannot read the archive from standard input." : `Cannot read the file ${file}.`);
	}
	if (size > MAX_ARCHIVE_BYTES) {
		throw new CommandError(`The archive is larger than ${MAX_ARCHIVE_BYTES / MEBIBYTE} MiB, which no plugin's may be.`);
	}
	return Buffer.concat(chunks);
}

/** The API's configuration. Its refusals name variables, never their values. */
function readConfig(): Config {
	try {
		return loadConfig();
	} catch (error) {
		throw new CommandError(error instanceof Error ? error.message : "The configuration cannot be read.");
	}
}

/** One line for the admin about a failure: never a stack, a query or a connection string. */
export function failureLine(error: unknown): string {
	let message: string;
	if (ERRORS_FOR_THE_ADMIN.some((kind) => error instanceof kind)) {
		message = (error as Error).message;
	} else if (error instanceof DependencyUnavailableError) {
		message = "Postgres does not answer. Check that it is running and that DATABASE_URL reaches it, then run the command again.";
	} else {
		message = `The command failed. ${describeErrorForLog(error).split("\n")[0]}`;
	}
	// A refusal may quote the archive, whose text could otherwise move the cursor or reorder the line.
	const line = [...message].map((character) => (hasControlCharacters(character) || hasBidiControls(character) ? "?" : character)).join("");
	return line.endsWith(".") ? line : `${line}.`;
}

async function outputOf(commandArguments: readonly string[]): Promise<string> {
	const { name, operands, checkerSettings } = parseArguments(commandArguments);
	const command = COMMANDS.get(name);
	if (
		command === undefined ||
		operands.length !== (command.takesOperand ? 1 : 0) ||
		(checkerSettings !== undefined && !command.takesSettings)
	) {
		throw new CommandError(USAGE);
	}
	const config = readConfig();
	const postgres = createPostgres(config.databaseUrl);
	const store = createInstalledPluginStore(postgres.db, {
		config,
		redis: {
			// Opened only for a change that is committed, so a command that changes nothing does not need Valkey.
			publish: async (channel, message) => {
				const redis = createRequestRedisConnection(config.redisUrl, "plugins");
				try {
					return await redis.publish(channel, message);
				} finally {
					redis.disconnect();
				}
			},
		},
	});
	try {
		return await command.run(store, operands[0] ?? "", checkerSettings);
	} finally {
		await postgres.close();
	}
}

/** Runs the command and ends the process, which a plugin's own code could otherwise keep alive. */
export async function runPluginCommand(commandArguments: readonly string[]): Promise<never> {
	try {
		process.stdout.write(`${await outputOf(commandArguments)}\n`);
		process.exit(0);
	} catch (error) {
		process.stderr.write(`${failureLine(error)}\n`);
		process.exit(1);
	}
}
