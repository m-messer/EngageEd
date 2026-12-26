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
});
