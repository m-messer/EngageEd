import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { expect } from "vitest";

/*
 * F15, slice store: the plugins command, run as an admin runs it, in a
 * process of its own (ADR-016). The image runs the compiled dist/plugins.js;
 * this runs the same entry, src/plugins.ts, through ts-node, which compiles
 * it to CommonJS with the app's own settings. So nothing has to be built
 * first, and imports behave as they do in the image.
 */

const apiRoot = resolve(import.meta.dirname, "../..");

/** Long enough for a busy machine; a command that leaves a connection open never exits by itself. */
const COMMAND_TIMEOUT_MS = 30_000;

export type CommandOutcome = { status: number | null; stdout: string; stderr: string };

export type CommandOptions = {
	env?: Record<string, string>;
	/** Written to standard input, which is then closed unless `keepOpen`. */
	input?: Uint8Array;
	keepOpen?: boolean;
};

/** Runs the command with only the variables given beside the shell's own, and gives how it ended. */
export function runPluginCommand(args: readonly string[], { env = {}, input, keepOpen = false }: CommandOptions = {}): Promise<CommandOutcome> {
	return new Promise((settle, reject) => {
		const child = spawn(process.execPath, ["-r", "ts-node/register/transpile-only", "src/plugins.ts", ...args], {
			cwd: apiRoot,
			env: { PATH: process.env.PATH, HOME: process.env.HOME, TS_NODE_PROJECT: "tsconfig.json", ...env },
		});
		const stdout: Uint8Array[] = [];
		const stderr: Uint8Array[] = [];
		child.stdout.on("data", (chunk: Uint8Array) => stdout.push(chunk));
		child.stderr.on("data", (chunk: Uint8Array) => stderr.push(chunk));
		// The command may stop reading before everything is written, which is no failure of the test's.
		child.stdin.on("error", () => undefined);
		const timer = setTimeout(() => child.kill("SIGKILL"), COMMAND_TIMEOUT_MS);
		child.on("error", reject);
		child.on("close", (status) => {
			clearTimeout(timer);
			settle({ status, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") });
		});
		if (input !== undefined) {
			child.stdin.write(input);
		}
		if (!keepOpen) {
			child.stdin.end();
		}
	});
}

/** Checks that a command failed with one plain sentence and nothing on standard output, and gives the sentence. */
export function failureOf({ status, stdout, stderr }: CommandOutcome): string {
	expect(status, "the command was stopped, not finished").not.toBeNull();
	expect(status, stdout).not.toBe(0);
	expect(stdout).toBe("");
	const line = stderr.trim();
	expect(line).not.toBe("");
	expect(line.split("\n")).toHaveLength(1);
	expect(line.endsWith("."), line).toBe(true);
	expect(line).not.toContain("Error:");
	return line;
}
