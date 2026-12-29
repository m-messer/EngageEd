import { createHash, createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { PluginManifest } from "@engageed/plugin-sdk";
import { pack, type Header } from "tar-stream";
import { expect } from "vitest";
import { PluginArchiveError, type KeyPair, type PluginArchive, type PluginArchiveErrorCode } from "../../src/index.js";

/*
 * Archives, keys and signatures made without the package under test, so a
 * test of reading does not lean on packing, nor one of verifying on signing.
 */

export const SAMPLE_ID = "uk.ac.kcl.sample";
export const KEY_ID = "kcl-2026";

export const sampleManifest: PluginManifest = {
	id: SAMPLE_ID,
	name: "Sample",
	version: "1.0.0",
	requires: "^1.0.0",
	publisher: "King's College London",
	licence: "AGPL-3.0-or-later",
	maturity: "alpha",
};

export function bytesOf(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

export function textOf(bytes: Uint8Array): string {
	return new TextDecoder().decode(bytes);
}

/** The files of a small valid plugin, `SIGNATURE` left out. */
export function sampleFiles(manifest: unknown = sampleManifest): Map<string, Uint8Array> {
	return new Map([
		["manifest.json", bytesOf(JSON.stringify(manifest))],
		["server.mjs", bytesOf("export default 1;")],
		["web.mjs", bytesOf("export default 2;")],
		["web.css", bytesOf(".sample{}")],
		["Answer-Bx12_z.mjs", bytesOf("export {};")],
	]);
}

/** One tar entry, a plain file unless it gives another type. */
export interface TarEntry {
	name: string;
	contents?: Uint8Array;
	type?: Header["type"];
	linkname?: string;
}

/** Packs entries as they are, however wrong, as an uncompressed tar. */
export async function tarOf(entries: readonly TarEntry[]): Promise<Buffer> {
	const tar = pack();
	for (const { name, contents = new Uint8Array(), type = "file", linkname } of entries) {
		if (type === "file") {
			tar.entry({ name, type }, Buffer.from(contents));
		} else {
			tar.entry({ name, type, linkname }).end(undefined);
		}
	}
	tar.finalize();
	const chunks: Uint8Array[] = [];
	for await (const chunk of tar) {
		chunks.push(chunk as Uint8Array);
	}
	return Buffer.concat(chunks);
}

/** The entries of a valid archive, `SIGNATURE` last; its signature is of the right form but by no known key. */
export function sampleEntries(files: ReadonlyMap<string, Uint8Array> = sampleFiles()): TarEntry[] {
	const entries: TarEntry[] = [...files].map(([name, contents]) => ({ name, contents }));
	return [...entries, { name: "SIGNATURE", contents: signatureFile() }];
}

/** A gzipped tar of the entries. */
export async function archiveOf(entries: readonly TarEntry[]): Promise<Uint8Array> {
	return gzipSync(await tarOf(entries));
}

/** The bytes of a `SIGNATURE` file, with any of its fields replaced. */
export function signatureFile(fields: Record<string, unknown> = {}): Uint8Array {
	const signature = { format: 1, alg: "ed25519", keyId: KEY_ID, sig: Buffer.alloc(64).toString("base64"), ...fields };
	return bytesOf(JSON.stringify(signature));
}

/** A new Ed25519 key pair in the package's encoding, made with Node alone. */
export function newKeyPair(): KeyPair {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	return {
		privateKey: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
		publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
	};
}

/** The text a signature covers, built from ADR-016's words rather than with the package. */
export function expectedSignedText(files: ReadonlyMap<string, Uint8Array>): Uint8Array {
	const names = [...files.keys()].filter((name) => name !== "SIGNATURE").sort();
	const lines = names.map((name) => {
		const contents = files.get(name) as Uint8Array;
		return `${createHash("sha256").update(contents).digest("hex")} ${contents.length} ${name}\n`;
	});
	return bytesOf(`engageed-plugin-archive-v1\n${lines.join("")}`);
}

/** Signs files with Node alone and gives the bytes of their `SIGNATURE` file. */
export function signIndependently(files: ReadonlyMap<string, Uint8Array>, privateKey: string, keyId = KEY_ID): Uint8Array {
	const key = createPrivateKey({ key: Buffer.from(privateKey, "base64"), format: "der", type: "pkcs8" });
	return signatureFile({ keyId, sig: sign(null, expectedSignedText(files), key).toString("base64") });
}

/** An archive as reading one gives it, signed with the key. */
export function signedArchive(keyPair: KeyPair, manifest: PluginManifest = sampleManifest): PluginArchive {
	const files = sampleFiles(manifest);
	return { manifest, files, signature: signIndependently(files, keyPair.privateKey) };
}

/** Runs something that must be refused and gives the refusal, checking its code. */
export async function refusal(action: () => unknown, code: PluginArchiveErrorCode): Promise<PluginArchiveError> {
	let thrown: unknown;
	try {
		await action();
	} catch (error) {
		thrown = error;
	}
	expect(thrown).toBeInstanceOf(PluginArchiveError);
	const refused = thrown as PluginArchiveError;
	expect(refused.code).toBe(code);
	expect(refused.message.trim()).not.toBe("");
	return refused;
}

/** Whether text could move a terminal's cursor or start a new line in a log. */
export function hasControlCharacter(text: string): boolean {
	return [...text].some((character) => {
		const codePoint = character.codePointAt(0) ?? 0;
		return codePoint < 32 || (codePoint >= 127 && codePoint < 160);
	});
}
