import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { archiveOf, manifestOf, newPublisher, trustedKeysText } from "../support/plugin-archives";
import { failureOf, runPluginCommand } from "../support/plugin-command";
import { closedPort } from "../support/services";

// F15, slice store: the plugins command (ADR-016) as far as it goes without
// a database: how it is used, and what it refuses before it needs one. The
// rest is in acceptance/live-install-command.live.spec.ts.

const PLUGIN_ID = "org.example.tick";
const MEBIBYTE = 1024 * 1024;
const publisher = newPublisher("example-2026", "org.example");
const stranger = newPublisher("stranger-2026", "org.example");

let folder: string;
let env: Record<string, string>;

beforeAll(async () => {
	folder = mkdtempSync(join(tmpdir(), "engageed-command-"));
	const port = await closedPort();
	env = {
		DATABASE_URL: `postgres://engageed:a-password@127.0.0.1:${port}/engageed`,
		REDIS_URL: `redis://127.0.0.1:${port}`,
		PLUGIN_TRUSTED_KEYS: trustedKeysText([publisher]),
	};
});

afterAll(() => {
	rmSync(folder, { recursive: true, force: true });
});

/** Writes an archive to a file of its own and gives the file. */
function fileOf(name: string, bytes: Uint8Array): string {
	const file = join(folder, name);
	writeFileSync(file, bytes);
	return file;
}

describe("the plugins command", { timeout: 60_000 }, () => {
	it.each([
		["no command", []],
		["a command it does not know", ["upgrade", PLUGIN_ID]],
		["a word that every object has", ["constructor"]],
		["install without a file", ["install"]],
		["enable without an id", ["enable"]],
		["disable without an id", ["disable"]],
		["remove without an id", ["remove"]],
		["more than it takes", ["enable", PLUGIN_ID, "org.example.tock"]],
		["list with an id", ["list", PLUGIN_ID]],
	])("given %s, says how it is used", async (_what, args) => {
		const sentence = failureOf(await runPluginCommand(args, { env }));

		for (const command of ["install", "list", "enable", "disable", "remove"]) {
			expect(sentence).toContain(command);
		}
	});

	it("says which file it cannot read", async () => {
		const missing = join(folder, "missing.tgz");

		expect(failureOf(await runPluginCommand(["install", missing], { env }))).toContain(missing);
	});

	it("gives an archive's refusal as the archive's own sentence, before it needs the database", async () => {
		const { bytes } = await archiveOf({ manifest: manifestOf(PLUGIN_ID) }, stranger);

		const sentence = failureOf(await runPluginCommand(["install", fileOf("stranger.tgz", bytes)], { env }));

		expect(sentence).toContain("stranger-2026");
		expect(sentence).toContain("not trusted");
	});

	it("says that no key is trusted when none is, naming the setting", async () => {
		const { bytes } = await archiveOf({ manifest: manifestOf(PLUGIN_ID) }, publisher);

		const outcome = await runPluginCommand(["install", fileOf("tick.tgz", bytes)], { env: { ...env, PLUGIN_TRUSTED_KEYS: "" } });

		expect(failureOf(outcome)).toContain("PLUGIN_TRUSTED_KEYS");
	});

	it("says that a malformed setting is, without repeating the key", async () => {
		const { publicKey } = publisher.trustedKey;

		const sentence = failureOf(await runPluginCommand(["list"], { env: { ...env, PLUGIN_TRUSTED_KEYS: `example-2026:${publicKey}` } }));

		expect(sentence).toContain("PLUGIN_TRUSTED_KEYS");
		expect(sentence).not.toContain(publicKey);
	});

	it("says that the database does not answer, without its password", async () => {
		const sentence = failureOf(await runPluginCommand(["list"], { env }));

		expect(sentence.toLowerCase()).toContain("postgres");
		expect(sentence).not.toContain("a-password");
	});

	// Standard input is left open: a command that waits for its end before it counts never finishes.
	it("stops reading an archive from standard input once it is larger than 20 MiB", async () => {
		const outcome = await runPluginCommand(["install", "-"], { env, input: new Uint8Array(24 * MEBIBYTE), keepOpen: true });

		expect(failureOf(outcome)).toContain("larger than 20 MiB");
	});

	it("refuses a file larger than 20 MiB the same way", async () => {
		const file = fileOf("large.tgz", new Uint8Array(20 * MEBIBYTE + 1));

		expect(failureOf(await runPluginCommand(["install", file], { env }))).toContain("larger than 20 MiB");
	});

	// F15, slice checker-settings (ADR-016): settings for an installed plugin's checker.
	it("says how to give a plugin's checker its settings, and how to change them", async () => {
		const sentence = failureOf(await runPluginCommand([], { env }));

		expect(sentence).toContain("--checker KEY=value");
		expect(sentence).toContain("configure <id>");
	});

	it.each([
		["settings for list", ["list", "--checker", "URL=http://checker.example.org"]],
		["settings for enable", ["enable", PLUGIN_ID, "--checker", "URL=http://checker.example.org"]],
		["settings for disable", ["disable", PLUGIN_ID, "--checker", "URL=http://checker.example.org"]],
		["settings for remove", ["remove", PLUGIN_ID, "--checker", "URL=http://checker.example.org"]],
		["configure without an id", ["configure"]],
		["configure with two ids", ["configure", PLUGIN_ID, "org.example.tock", "--checker", "URL=http://checker.example.org"]],
		["install with two files and settings", ["install", "a.tgz", "b.tgz", "--checker", "URL=http://checker.example.org"]],
	])("given %s, says how it is used", async (_what, args) => {
		const sentence = failureOf(await runPluginCommand(args, { env }));

		expect(sentence).toContain("configure");
		expect(sentence).toContain("--checker");
	});

	/** Runs an install of a trusted archive with the arguments after the file, against no database. */
	async function installWith(settingsArguments: readonly string[]): Promise<string> {
		const { bytes } = await archiveOf({ manifest: manifestOf(PLUGIN_ID), envName: "TICK", optionKeys: ["URL", "TOKEN"] }, publisher);
		return failureOf(await runPluginCommand(["install", fileOf("checked.tgz", bytes), ...settingsArguments], { env }));
	}

	it("says that --checker needs a setting after it", async () => {
		const sentence = await installWith(["--checker"]);

		expect(sentence).toContain("--checker");
		expect(sentence.toLowerCase()).not.toContain("postgres");
	});

	it.each([
		["no equals sign", "TOKENs3cret-value"],
		["no key", "=s3cret-value"],
	])("refuses a setting with %s before it needs the database, without repeating it", async (_what, pair) => {
		const sentence = await installWith(["--checker", pair]);

		expect(sentence).toContain("KEY=value");
		expect(sentence).not.toContain("s3cret-value");
		expect(sentence.toLowerCase()).not.toContain("postgres");
	});

	it("refuses a key given twice before it needs the database, naming the key and neither value", async () => {
		const sentence = await installWith(["--checker", "TOKEN=first-s3cret", "--checker", "TOKEN=second-s3cret"]);

		expect(sentence).toContain("TOKEN");
		expect(sentence).toContain("twice");
		expect(sentence).not.toContain("first-s3cret");
		expect(sentence).not.toContain("second-s3cret");
		expect(sentence.toLowerCase()).not.toContain("postgres");
	});

	it("refuses a malformed setting and a repeated key with sentences of their own", async () => {
		const malformed = await installWith(["--checker", "TOKEN"]);
		const repeated = await installWith(["--checker", "TOKEN=a", "--checker", "TOKEN=b"]);

		expect(malformed).not.toBe(repeated);
	});

	it("refuses a malformed setting for configure too, before it needs the database", async () => {
		const sentence = failureOf(await runPluginCommand(["configure", PLUGIN_ID, "--checker", "s3cret-value"], { env }));

		expect(sentence).toContain("KEY=value");
		expect(sentence).not.toContain("s3cret-value");
		expect(sentence.toLowerCase()).not.toContain("postgres");
	});

	it("says that PLUGIN_CHECKER_HOSTS is malformed, without repeating it", async () => {
		const sentence = failureOf(
			await runPluginCommand(["list"], { env: { ...env, PLUGIN_CHECKER_HOSTS: "checker.example.org,https://grader.example.org" } }),
		);

		expect(sentence).toContain("PLUGIN_CHECKER_HOSTS");
		expect(sentence).toContain("entry 2");
		expect(sentence).not.toContain("grader.example.org");
	});

	// F15, slice checker-settings, review finding 2: secret settings come from
	// a file, so that no argument, shell history or process list holds them.
	describe("--checker-file", () => {
		/** Writes a settings file and gives its path. */
		function settingsFile(name: string, text: string): string {
			const file = join(folder, name);
			writeFileSync(file, text);
			return file;
		}

		it("is in the usage, with standard input for configure", async () => {
			const sentence = failureOf(await runPluginCommand([], { env }));

			expect(sentence).toContain("--checker-file <file");
			expect(sentence).toContain("--checker KEY=value");
		});

		it.each([
			["list", ["list"]],
			["enable", ["enable", PLUGIN_ID]],
			["remove", ["remove", PLUGIN_ID]],
		])("is refused for %s with the usage", async (_what, args) => {
			const file = settingsFile("unused.env", "TOKEN=s3cret-value\n");

			const sentence = failureOf(await runPluginCommand([...args, "--checker-file", file], { env }));

			expect(sentence).toContain("configure");
			expect(sentence).toContain("--checker-file");
		});

		it("names a settings file it cannot read, before it needs the database", async () => {
			const missing = join(folder, "missing.env");

			const sentence = failureOf(await runPluginCommand(["configure", PLUGIN_ID, "--checker-file", missing], { env }));

			expect(sentence).toContain(missing);
			expect(sentence).toContain("checker settings");
			expect(sentence.toLowerCase()).not.toContain("postgres");
		});

		it("refuses to read both the archive and the settings from standard input, with a sentence of its own", async () => {
			const { bytes } = await archiveOf({ manifest: manifestOf(PLUGIN_ID), envName: "TICK", optionKeys: ["URL", "TOKEN"] }, publisher);

			const sentence = failureOf(await runPluginCommand(["install", "-", "--checker-file", "-"], { env, input: bytes }));
			const usage = failureOf(await runPluginCommand([], { env }));

			expect(sentence).toContain("standard input");
			expect(sentence).not.toBe(usage);
			expect(sentence.toLowerCase()).not.toContain("postgres");
		});

		it("refuses a malformed line by its number, before it needs the database, without repeating it", async () => {
			const file = settingsFile("malformed.env", "# settings\ns3cret-value\n");

			const sentence = failureOf(await runPluginCommand(["configure", PLUGIN_ID, "--checker-file", file], { env }));

			expect(sentence).toContain("line 2");
			expect(sentence).not.toContain("s3cret-value");
			expect(sentence.toLowerCase()).not.toContain("postgres");
		});

		it("refuses a key in the file that is also given as an argument, repeating neither value", async () => {
			const file = settingsFile("repeated.env", "TOKEN=file-s3cret\n");

			const sentence = failureOf(
				await runPluginCommand(["configure", PLUGIN_ID, "--checker", "TOKEN=argument-s3cret", "--checker-file", file], { env }),
			);

			expect(sentence).toContain("TOKEN");
			expect(sentence).toContain("twice");
			expect(sentence).not.toContain("file-s3cret");
			expect(sentence).not.toContain("argument-s3cret");
		});

		it("refuses a settings file larger than 64 KiB, before it needs the database", async () => {
			const file = settingsFile("large.env", `TOKEN=${"x".repeat(64 * 1024)}\n`);

			const sentence = failureOf(await runPluginCommand(["configure", PLUGIN_ID, "--checker-file", file], { env }));

			expect(sentence).toContain("64 KiB");
			expect(sentence.toLowerCase()).not.toContain("postgres");
		});

		it("reads the settings from standard input for configure, reaching the database only then", async () => {
			const sentence = failureOf(
				await runPluginCommand(["configure", PLUGIN_ID, "--checker-file", "-"], { env, input: Buffer.from("TOKEN=s3cret-value\n") }),
			);

			expect(sentence.toLowerCase()).toContain("postgres");
			expect(sentence).not.toContain("s3cret-value");
		});
	});
});
