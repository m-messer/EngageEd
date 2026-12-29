import { randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import type { PluginManifest } from "@engageed/plugin-sdk";
import { type ArchiveFiles, generateKeyPair, packArchive, signFiles, type SigningKey, type TrustedKey } from "@engageed/plugin-archive";

/*
 * F15, slice store: archives of small plugins to install (ADR-016). Their
 * code is written out rather than built, which is quicker and lets a test get
 * one thing wrong. Every key is made for the run and never kept.
 */

/** A publisher: a key to sign with, and the entry an operator trusts it by. */
export type Publisher = { signingKey: SigningKey; trustedKey: TrustedKey };

export function newPublisher(keyId: string, idPrefix: string): Publisher {
	const { privateKey, publicKey } = generateKeyPair();
	return { signingKey: { keyId, privateKey }, trustedKey: { keyId, idPrefix, publicKey } };
}

/** The trusted keys as PLUGIN_TRUSTED_KEYS holds them. */
export function trustedKeysText(publishers: readonly Publisher[]): string {
	return publishers.map(({ trustedKey: { keyId, idPrefix, publicKey } }) => `${keyId}:${idPrefix}:${publicKey}`).join(",");
}

export type PluginSource = {
	manifest: PluginManifest;
	/** What the code gives as its type; the id unless a test says otherwise. */
	type?: string;
	contentVersion?: number;
	/** The plugin has a checker part of this name when it is given. */
	envName?: string;
	/** The body of the checker part's option parsing, for one that refuses what it is given. */
	parseOptions?: string;
	/** The keys the checker part's options declare, as the keys of a zod object's shape; none when left out. */
	optionKeys?: readonly string[];
	/** The body of the checker part's `createChecker`, which has the parsed `options`. */
	createChecker?: string;
	/** Whether the plugin has a server part. */
	serverPart?: boolean;
	/** Text only this archive holds, so two of the same version can have other files, and a test can tell which code ran. */
	label?: string;
	/** Browser code in place of a component that uses the host's Vue. */
	web?: string;
	/** The whole of server.mjs, in place of the plugin described. */
	server?: string;
};

export function manifestOf(id: string, version = "1.0.0", requires = "^1.0.0"): PluginManifest {
	return { id, name: "Test plugin", version, requires, publisher: "Example Org", licence: "AGPL-3.0-or-later", maturity: "alpha" };
}

type RunsHolder = { engageedTestRuns?: string[] };

/** Whether server code with the label has been run in this process. */
export function hasRun(label: string): boolean {
	return ((globalThis as RunsHolder).engageedTestRuns ?? []).includes(label);
}

/** The line that records, wherever the code is imported, that the code with this label ran. */
function recordsRun(label: string): string {
	return `globalThis.engageedTestRuns = [...(globalThis.engageedTestRuns ?? []), ${JSON.stringify(label)}];`;
}

function checkerPart({ envName, parseOptions, optionKeys, createChecker }: PluginSource): string {
	if (envName === undefined) {
		return "";
	}
	const shape = optionKeys === undefined ? "" : `shape: { ${optionKeys.map((key) => `${JSON.stringify(key)}: schema`).join(", ")} }, `;
	return `checked: {
		envName: ${JSON.stringify(envName)},
		options: { ${shape}safeParse: (value) => { ${parseOptions ?? "return { success: true, data: value };"} } },
		createChecker: (options) => { ${createChecker ?? "return { check: async () => ({ correct: true }), equivalent: async () => true };"} },
		referencesToCheck: (input) => ({ references: input.references ?? [], settings: {} }),
		previewSettings: () => ({}),
		toCheckRequest: () => ({ references: [], response: "", settings: {} }),
	},`;
}

function serverCode(source: PluginSource, label: string): string {
	const contentVersion = source.contentVersion ?? 1;
	const upgrades = Array.from({ length: contentVersion - 1 }, (_value, index) => `${index + 1}: (content) => content`);
	const serverPart = "server: { toStoredContent: (input) => input, toStudentContent: () => ({}), validateAnswer: () => undefined },";
	return `
${recordsRun(label)}
const schema = { safeParse: (value) => ({ success: true, data: value }) };
export default {
	manifest: ${JSON.stringify(source.manifest)},
	type: ${JSON.stringify(source.type ?? source.manifest.id)},
	shared: {
		schemas: { content: schema, contentInput: schema, studentContent: schema, answer: schema, results: schema, feedback: schema },
		contentVersion: ${contentVersion},
		upgrades: { ${upgrades.join(", ")} },
		summarise: () => ({}),
		feedbackFor: () => ({ verdict: "ungraded", feedback: {} }),
	},
	${source.serverPart === false ? "" : serverPart}
	${checkerPart(source)}
};
`;
}

export type TestArchive = { bytes: Uint8Array; files: ArchiveFiles; label: string };

/** Packs files as an archive signed by the publisher. */
export async function signedArchiveOf(files: ArchiveFiles, { signingKey }: Publisher): Promise<Uint8Array> {
	return packArchive(new Map([...files, ["SIGNATURE", signFiles(files, signingKey)]]));
}

/** An archive of the plugin described, signed by the publisher. */
export async function archiveOf(source: PluginSource, publisher: Publisher): Promise<TestArchive> {
	const label = source.label ?? randomUUID();
	const text = new TextEncoder();
	const files = new Map([
		["manifest.json", text.encode(JSON.stringify(source.manifest))],
		["server.mjs", text.encode(source.server === undefined ? serverCode(source, label) : `${recordsRun(label)}\n${source.server}`)],
		["web.mjs", text.encode(source.web ?? 'import { h } from "vue";\nexport default { render: () => h("p") };\n')],
	]);
	return { bytes: await signedArchiveOf(files, publisher), files, label };
}

/** The same files in other bytes, as another machine's compression gives. */
export function recompressed(archive: Uint8Array): Uint8Array {
	return gzipSync(gunzipSync(archive), { level: 1 });
}
