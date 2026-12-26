import { createReadStream } from "node:fs";
import { DEFAULT_MAX_UNPACKED_BYTES, PluginArchiveError } from "@engageed/plugin-archive";
import { PluginLoadError } from "@engageed/plugin-archive/load";
import { hasBidiControls, hasControlCharacters, PluginRegistryError } from "@engageed/plugin-sdk";
import { type Config, loadConfig } from "./config";
import { describeErrorForLog } from "./middleware/errors";
import { DependencyUnavailableError } from "./services/errors";
import {
	type Announcement,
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
	"Usage: node dist/plugins.js install <file, or - for standard input> | list | enable <id> | disable <id> | remove <id>.";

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
	run(store: InstalledPluginStore, operand: string): Promise<string>;
};

const COMMANDS: ReadonlyMap<string, Command> = new Map([
	["install", { takesOperand: true, run: install }],
	["list", { takesOperand: false, run: list }],
	["enable", { takesOperand: true, run: enable }],
	["disable", { takesOperand: true, run: disable }],
	["remove", { takesOperand: true, run: remove }],
]);

async function install(store: InstalledPluginStore, file: string): Promise<string> {
	const result = await store.install(await readBytes(file));
	const installed = (await store.list()).find(({ id }) => id === result.id);
	return describeInstall(result, installed?.enabled ?? false);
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
	const [name, ...operands] = commandArguments;
	const command = COMMANDS.get(name ?? "");
	if (command === undefined || operands.length !== (command.takesOperand ? 1 : 0)) {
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
		return await command.run(store, operands[0] ?? "");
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
