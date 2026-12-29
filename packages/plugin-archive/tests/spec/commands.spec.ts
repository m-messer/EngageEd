import { spawnSync } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildPlugin } from "../../src/build.js";
import { readArchive, verifyArchive } from "../../src/index.js";
import { newKeyPair } from "../support/archives.js";
import { removeTemporaryFolders, repositoryRoot, temporaryFolder } from "../support/built.js";
import { PLUGIN_ID, pluginFolder, serverSource, styledFiles } from "../support/plugin-folders.js";

/*
 * F15, slice build: the engageed-plugin command, run as a plugin's author
 * runs it, in a process of its own.
 */

const packageRoot = join(repositoryRoot, "packages/plugin-archive");
const KEY_ID = "example-2026";

interface Outcome {
	status: number | null;
	stdout: string;
	stderr: string;
}

/** Runs the command that package.json names, in a shell left set for development, as an author's may be. */
function run(...commandArguments: string[]): Outcome {
	const { bin } = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { bin: Record<string, string> };
	const { status, stdout, stderr } = spawnSync(process.execPath, [join(packageRoot, bin["engageed-plugin"]), ...commandArguments], {
		cwd: temporaryFolder(),
		encoding: "utf8",
		env: { ...process.env, NODE_ENV: "development" },
	});
	return { status, stdout, stderr };
}

/** Checks that a command failed with one line for a person, without a stack or an error's name, and gives the line. */
function failureOf({ status, stderr }: Outcome): string {
	expect(status).not.toBe(0);
	const line = stderr.trim();
	expect(line.split("\n")).toHaveLength(1);
	expect(line.endsWith("."), line).toBe(true);
	expect(line).not.toContain("Error:");
	return line;
}

/** Writes a new private key as keygen does, and gives its file and its public key. */
function writeKey(): { keyFile: string; privateKey: string; publicKey: string } {
	const { privateKey, publicKey } = newKeyPair();
	const keyFile = join(temporaryFolder(), "signing-key");
	writeFileSync(keyFile, `${privateKey}\n`, { mode: 0o600 });
	return { keyFile, privateKey, publicKey };
}

afterAll(() => {
	removeTemporaryFolders();
});

describe("engageed-plugin keygen", () => {
	it("writes the private key alone, readable by its owner only, and prints the public key", () => {
		const folder = join(temporaryFolder(), "new", "keys");

		const { status, stdout, stderr } = run("keygen", "--out", folder);

		expect(status, stderr).toBe(0);
		const names = readdirSync(folder);
		expect(names).toHaveLength(1);
		const keyFile = join(folder, names[0]);
		expect(statSync(keyFile).mode & 0o777).toBe(0o600);
		const privateKey = readFileSync(keyFile, "utf8").trim();
		const key = createPrivateKey({ key: Buffer.from(privateKey, "base64"), format: "der", type: "pkcs8" });
		expect(key.asymmetricKeyType).toBe("ed25519");
		const publicKey = createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64");
		expect(stdout).toContain(publicKey);
		expect(stdout + stderr).not.toContain(privateKey);
	});

	it("refuses to overwrite a key, naming its file", () => {
		const folder = temporaryFolder();
		run("keygen", "--out", folder);
		const names = readdirSync(folder);
		expect(names).toHaveLength(1);
		const before = readFileSync(join(folder, names[0]), "utf8");

		const second = run("keygen", "--out", folder);

		expect(failureOf(second)).toContain(names[0]);
		expect(readdirSync(folder)).toEqual(names);
		expect(readFileSync(join(folder, names[0]), "utf8")).toBe(before);
		expect(second.stdout + second.stderr).not.toContain(before.trim());
	});
});

describe("engageed-plugin build", () => {
	it("builds, signs and packs a plugin, the same whatever NODE_ENV the shell has", async () => {
		const folder = pluginFolder(styledFiles);
		const { keyFile, privateKey, publicKey } = writeKey();
		const archiveFile = join(temporaryFolder(), "tick.tgz");

		const { status, stdout, stderr } = run("build", folder, "--out", archiveFile, "--key-id", KEY_ID, "--key-file", keyFile);

		expect(status, stderr).toBe(0);
		expect(stdout + stderr).not.toContain(privateKey);
		const archive = await readArchive(readFileSync(archiveFile));
		expect(archive.manifest.id).toBe(PLUGIN_ID);
		expect(() => verifyArchive(archive, [{ keyId: KEY_ID, idPrefix: PLUGIN_ID, publicKey }])).not.toThrow();
		// This process has NODE_ENV set to test, the command had it set to development.
		const builtHere = await buildPlugin({ root: folder });
		expect([...archive.files.keys()].sort()).toEqual([...builtHere.keys()].sort());
		for (const [name, contents] of builtHere) {
			expect(Buffer.from(archive.files.get(name) ?? []).equals(contents), name).toBe(true);
		}
	});

	it("fails with the build's own sentence and writes no archive when the plugin cannot be built", () => {
		const folder = pluginFolder({
			"src/server.ts": `import { readFileSync } from "node:fs";\nexport const kept = readFileSync;\n${serverSource}`,
		});
		const archiveFile = join(temporaryFolder(), "tick.tgz");

		const outcome = run("build", folder, "--out", archiveFile, "--key-id", KEY_ID, "--key-file", writeKey().keyFile);

		expect(failureOf(outcome)).toContain("node:fs");
		expect(existsSync(archiveFile)).toBe(false);
	});

	it("reads back what it packed: an archive over the size limit fails, and is not written", () => {
		const oversized = "x".repeat(21 * 1024 * 1024);
		const folder = pluginFolder({ "src/server.ts": `${serverSource}\nexport const oversized = "${oversized}";\n` });
		const archiveFile = join(temporaryFolder(), "tick.tgz");

		const outcome = run("build", folder, "--out", archiveFile, "--key-id", KEY_ID, "--key-file", writeKey().keyFile);

		expect(failureOf(outcome)).toContain("unpacks to more than");
		expect(existsSync(archiveFile)).toBe(false);
	});

	it("fails, repeating nothing of the file, when the key is not an Ed25519 key", () => {
		const { privateKey } = generateKeyPairSync("x25519");
		const otherKey = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
		const keyFile = join(temporaryFolder(), "signing-key");
		writeFileSync(keyFile, otherKey);
		const archiveFile = join(temporaryFolder(), "tick.tgz");

		const outcome = run("build", pluginFolder(), "--out", archiveFile, "--key-id", KEY_ID, "--key-file", keyFile);

		expect(failureOf(outcome)).toContain("Ed25519");
		expect(outcome.stdout + outcome.stderr).not.toContain(otherKey);
		expect(existsSync(archiveFile)).toBe(false);
	});

	it("fails, naming the key's file, when there is none", () => {
		const keyFile = join(temporaryFolder(), "no-such-key");

		const outcome = run("build", pluginFolder(), "--out", join(temporaryFolder(), "tick.tgz"), "--key-id", KEY_ID, "--key-file", keyFile);

		expect(failureOf(outcome)).toContain(keyFile);
	});
});

describe("engageed-plugin, told too little or something it does not know,", () => {
	it.each([
		{ told: ["keygen"], named: "--out" },
		{ told: ["build", ".", "--key-id", KEY_ID, "--key-file", "key"], named: "--out" },
		{ told: ["build", ".", "--out", "tick.tgz", "--key-file", "key"], named: "--key-id" },
		{ told: ["build", ".", "--out", "tick.tgz", "--key-id", KEY_ID], named: "--key-file" },
		{ told: ["build", "--out", "tick.tgz", "--key-id", KEY_ID, "--key-file", "key"], named: "folder" },
		{ told: ["publish"], named: "publish" },
		{ told: [], named: "keygen" },
		{ told: ["keygen", "--out", "keys", "--force"], named: "--force" },
	])("fails and names $named, told $told", ({ told, named }) => {
		expect(failureOf(run(...told))).toContain(named);
	});
});
