import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginManifest } from "@engageed/plugin-sdk";
import { packArchive, type KeyPair, type TrustedKey } from "../../src/index.js";
import { bytesOf, KEY_ID, sampleManifest, signIndependently } from "./archives.js";
import { repositoryRoot, temporaryFolder } from "./built.js";

/*
 * Runs archives in a real host process. Vitest rewrites the imports of the
 * code it runs, so only a process without it shows what Node does with a
 * plugin's server code, and whether the plugin gets the host's own SDK.
 */

/** What loading one archive gave: facts about the plugin, or the refusal. */
export interface LoadResult {
	manifest?: PluginManifest;
	type?: string;
	sharesAnswerError?: boolean;
	sharesCheckerError?: boolean;
	registered?: boolean;
	error?: { name?: string; code?: string; message?: string };
}

/** One time an archive's server code ran: its label, its file, and the mode of the folder under the temporary one that holds it. */
export interface CodeRun {
	label: string;
	file: string;
	privateFolderMode: number | null;
}

export interface HostOutcome {
	results: LoadResult[];
	runs: CodeRun[];
}

/** Loads archives in a new process, one after another unless `together`. */
export function loadInHost(archives: readonly Uint8Array[], trustedKeys: readonly TrustedKey[], together = false): HostOutcome {
	const { status, stdout, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL("./load-host.cjs", import.meta.url))], {
		cwd: temporaryFolder(),
		encoding: "utf8",
		env: { ...process.env, TMPDIR: temporaryFolder() },
		input: JSON.stringify({
			archives: archives.map((archive) => Buffer.from(archive).toString("base64")),
			trustedKeys,
			together,
			hostPackage: join(repositoryRoot, "apps/api/package.json"),
		}),
		timeout: 30_000,
	});
	if (status !== 0) {
		throw new Error(`The host process failed: ${stderr}`);
	}
	return JSON.parse(stdout) as HostOutcome;
}

/**
 * The source of a small server part that runs. It records each time it runs
 * under its label, and two of its functions throw the SDK's own errors, for
 * the host to recognise.
 */
export function serverSource({
	label = "sample",
	manifest = sampleManifest as unknown,
	before = "",
}: { label?: string; manifest?: unknown; before?: string } = {}): string {
	return `
import { AnswerError } from "@engageed/plugin-sdk";
import { CheckerRejectedError, defineServerPlugin } from "@engageed/plugin-sdk/server";
globalThis.engageedTestRuns = [...(globalThis.engageedTestRuns ?? []), { label: ${JSON.stringify(label)}, url: import.meta.url }];
${before}
const schema = { safeParse: (value) => ({ success: true, data: value }) };
const manifest = ${JSON.stringify(manifest)};
export default defineServerPlugin({
	manifest,
	type: manifest?.id,
	shared: {
		schemas: { content: schema, contentInput: schema, studentContent: schema, answer: schema, results: schema, feedback: schema },
		contentVersion: 1,
		summarise: () => ({}),
		feedbackFor: () => ({ verdict: "ungraded", feedback: {} }),
	},
	server: {
		toStoredContent: () => ({}),
		toStudentContent: () => { throw new CheckerRejectedError("Not read."); },
		validateAnswer: () => { throw new AnswerError("Not an answer."); },
	},
});
`;
}

/** A plugin's files: the server source given, and browser code that imports only the host's Vue. */
export function pluginFiles({
	server = serverSource(),
	web = 'import { h } from "vue";\nexport default { render: () => h("p") };\n',
	manifest = sampleManifest as unknown,
	chunks = {},
}: { server?: string; web?: string; manifest?: unknown; chunks?: Readonly<Record<string, string>> } = {}): Map<string, Uint8Array> {
	return new Map([
		["manifest.json", bytesOf(JSON.stringify(manifest))],
		["server.mjs", bytesOf(server)],
		["web.mjs", bytesOf(web)],
		...Object.entries(chunks).map(([name, code]): [string, Uint8Array] => [name, bytesOf(code)]),
	]);
}

/** The files packed as an archive the key signs. */
export function signedBy(keyPair: KeyPair, files: ReadonlyMap<string, Uint8Array>): Promise<Uint8Array> {
	return packArchive(new Map([...files, ["SIGNATURE", signIndependently(files, keyPair.privateKey)]]));
}

/** The key as an operator trusts it, for the sample plugin's publisher. */
export function trustedFor(keyPair: KeyPair): TrustedKey[] {
	return [{ keyId: KEY_ID, idPrefix: "uk.ac.kcl", publicKey: keyPair.publicKey }];
}
