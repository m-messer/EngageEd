import { createPublicKey } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { PluginArchiveError } from "./errors.js";
import { generateKeyPair, privateKeyOf } from "./keys.js";
import { packArchive } from "./pack.js";
import { readArchive } from "./read.js";
import { signFiles, verifyArchive } from "./signature.js";

/* The `engageed-plugin` command, which plugin authors make keys and build archives with. */

/** The file `keygen` writes the private key to, in the folder it is given. */
const KEY_FILE_NAME = "engageed-plugin.key";

const USAGE =
	"Usage: engageed-plugin keygen --out <folder>, or engageed-plugin build <folder> --out <file> --key-id <id> --key-file <file>.";

/** The command was used wrongly, or cannot do what it was asked. The message is one line for a person. */
class CommandError extends Error {}

const OPTION_NAMES = {
	keygen: ["out"],
	build: ["out", "key-id", "key-file"],
} as const;

type Command = keyof typeof OPTION_NAMES;

/** What a command line holds, checked against what the command takes. */
function parseCommandLine(argv: readonly string[]): { command: Command; values: Record<string, string>; positionals: string[] } {
	const [name, ...rest] = argv;
	if (name !== "keygen" && name !== "build") {
		throw new CommandError(`${name === undefined ? "No command given" : `Unknown command ${name}`}: use keygen or build. ${USAGE}`);
	}
	const { values, positionals } = parseArgs({
		args: rest,
		allowPositionals: true,
		strict: false,
		options: { out: { type: "string" }, "key-id": { type: "string" }, "key-file": { type: "string" } },
	});
	const taken: readonly string[] = OPTION_NAMES[name];
	for (const [option, value] of Object.entries(values)) {
		if (!taken.includes(option)) {
			throw new CommandError(`${name} does not take --${option}. ${USAGE}`);
		}
		if (typeof value !== "string") {
			throw new CommandError(`--${option} needs a value. ${USAGE}`);
		}
	}
	for (const option of taken) {
		if (values[option] === undefined) {
			throw new CommandError(`${name} needs --${option}. ${USAGE}`);
		}
	}
	const maximumPositionals = name === "build" ? 1 : 0;
	if (positionals.length > maximumPositionals) {
		throw new CommandError(`${name} takes ${maximumPositionals === 0 ? "no folder" : "one folder"}, not ${positionals.join(" ")}. ${USAGE}`);
	}
	if (name === "build" && positionals.length === 0) {
		throw new CommandError(`build needs the plugin's folder. ${USAGE}`);
	}
	return { command: name, values: values as Record<string, string>, positionals };
}

function keygen(folder: string): void {
	const { privateKey, publicKey } = generateKeyPair();
	mkdirSync(folder, { recursive: true });
	const keyFile = join(folder, KEY_FILE_NAME);
	try {
		// The flag fails when the file is there, so a key is never overwritten.
		writeFileSync(keyFile, `${privateKey}\n`, { flag: "wx", mode: 0o600 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") {
			throw new CommandError(`${keyFile} is there already, and a key is never overwritten. Choose another folder, or move that file.`);
		}
		throw new CommandError(`Cannot write ${keyFile}.`);
	}
	process.stdout.write(
		[
			`The private key is in ${keyFile}. Keep it secret and out of version control.`,
			"Give the operators who install your plugins this public key, with the key id you sign with:",
			publicKey,
			"",
		].join("\n"),
	);
}

async function build(folder: string, archiveFile: string, keyId: string, keyFile: string): Promise<void> {
	let privateKey: string;
	try {
		privateKey = readFileSync(keyFile, "utf8").trim();
	} catch {
		throw new CommandError(`Cannot read the key file ${keyFile}.`);
	}
	const signingKey = { keyId, privateKey };
	const publicKey = createPublicKey(privateKeyOf(signingKey)).export({ format: "der", type: "spki" }).toString("base64");
	// Vite is loaded only here, so making a key needs none of the build tools.
	const { buildPlugin } = await import("./build.js");
	const files = await buildPlugin({ root: resolve(folder) });
	const bytes = await packArchive(new Map([...files, ["SIGNATURE", signFiles(files, signingKey)]]));
	// Reading back what was packed, as an install will, so an archive it would refuse is never written.
	const archive = await readArchive(bytes);
	verifyArchive(archive, [{ keyId, idPrefix: archive.manifest.id, publicKey }]);
	writeFileSync(archiveFile, bytes);
	process.stdout.write(`Wrote ${archiveFile}: ${archive.manifest.id} ${archive.manifest.version}, ${bytes.length} bytes, signed with ${keyId}.\n`);
}

async function main(argv: readonly string[]): Promise<void> {
	const { command, values, positionals } = parseCommandLine(argv);
	if (command === "keygen") {
		keygen(values.out);
	} else {
		await build(positionals[0], values.out, values["key-id"], values["key-file"]);
	}
}

main(process.argv.slice(2)).catch((error: unknown) => {
	const known = error instanceof CommandError || error instanceof PluginArchiveError || (error instanceof Error && error.name === "PluginBuildError");
	const message = known ? (error as Error).message : `Something went wrong that the command does not know how to explain: ${String((error as Error)?.message ?? error).split("\n")[0]}`;
	process.stderr.write(`${message.endsWith(".") ? message : `${message}.`}\n`);
	process.exitCode = 1;
});
