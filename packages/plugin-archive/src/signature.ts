import { createHash, sign, verify } from "node:crypto";
import { z } from "zod";
import { inNameOrder, SIGNATURE_FILE, type ArchiveFiles, type PluginArchive } from "./archive-files.js";
import { PluginArchiveError } from "./errors.js";
import { privateKeyOf, publicKeyOf, type SigningKey, type TrustedKey } from "./keys.js";
import { parseJson, printable } from "./text.js";

/** The signed text's first line. It names the format, so a signature made for anything else never fits. */
const SIGNED_TEXT_FORMAT = "engageed-plugin-archive-v1";

const ALGORITHM = "ed25519";
/** Kept for when Node verifies them itself (ADR-015). */
const RESERVED_ALGORITHMS: readonly string[] = ["ml-dsa-65", "ed25519+ml-dsa-65"];
const ED25519_SIGNATURE_BYTES = 64;

/** What `SIGNATURE` holds, whatever its algorithm. */
const signatureSchema = z.strictObject({
	format: z.literal(1),
	alg: z.string(),
	keyId: z.string().min(1),
	sig: z.string().min(1).refine(isBase64),
});

type Signature = z.infer<typeof signatureSchema>;

/** Whether text is exactly how its bytes are written in base64. Node's decoder skips what it does not know. */
function isBase64(text: string): boolean {
	return Buffer.from(text, "base64").toString("base64") === text;
}

/** The exact bytes a signature covers. */
export function signedText(files: ArchiveFiles): Uint8Array {
	const lines = inNameOrder(files)
		.filter(([name]) => name !== SIGNATURE_FILE)
		.map(([name, contents]) => `${createHash("sha256").update(contents).digest("hex")} ${contents.length} ${name}\n`);
	return new TextEncoder().encode(`${SIGNED_TEXT_FORMAT}\n${lines.join("")}`);
}

/** Signs files and gives the bytes of their `SIGNATURE` file. */
export function signFiles(files: ArchiveFiles, key: SigningKey): Uint8Array {
	const signature: Signature = {
		format: 1,
		alg: ALGORITHM,
		keyId: key.keyId,
		sig: sign(null, signedText(files), privateKeyOf(key)).toString("base64"),
	};
	return new TextEncoder().encode(JSON.stringify(signature));
}

/** Throws unless a trusted key that covers the plugin's id signed exactly these files. */
export function verifyArchive(archive: PluginArchive, trustedKeys: readonly TrustedKey[]): void {
	const { keyId, sig } = parseSignature(archive.signature);
	const publicKey = publicKeyOf(findTrustedKey(keyId, archive.manifest.id, trustedKeys));
	if (!verify(null, signedText(archive.files), publicKey, sig)) {
		throw new PluginArchiveError(
			"signature_mismatch",
			`The signature is not the key "${printable(keyId)}"'s over these files. They may have been changed since they were signed.`,
		);
	}
}

/** Reads `SIGNATURE`, refusing any algorithm but the one this version checks. */
function parseSignature(contents: Uint8Array): { keyId: string; sig: Uint8Array } {
	const parsed = signatureSchema.safeParse(parseJson(contents));
	if (!parsed.success) {
		throw malformedSignature();
	}
	const { alg, keyId } = parsed.data;
	if (RESERVED_ALGORITHMS.includes(alg)) {
		throw new PluginArchiveError(
			"reserved_algorithm",
			`The archive is signed with ${alg}, which this version of EngageEd cannot check yet.`,
		);
	}
	if (alg !== ALGORITHM) {
		throw new PluginArchiveError(
			"unknown_algorithm",
			`The archive is signed with "${printable(alg)}", which is not an algorithm EngageEd knows.`,
		);
	}
	const sig = Buffer.from(parsed.data.sig, "base64");
	if (sig.length !== ED25519_SIGNATURE_BYTES) {
		throw malformedSignature();
	}
	return { keyId, sig };
}

function malformedSignature(): PluginArchiveError {
	return new PluginArchiveError("malformed_signature", `The archive's ${SIGNATURE_FILE} is not in the expected form.`);
}

/** The trusted key of an id that covers a plugin. An id may be listed more than once, for several prefixes. */
function findTrustedKey(keyId: string, pluginId: string, trustedKeys: readonly TrustedKey[]): TrustedKey {
	const named = trustedKeys.filter((key) => key.keyId === keyId);
	if (named.length === 0) {
		throw new PluginArchiveError("unknown_key", `The archive is signed with the key "${printable(keyId)}", which is not trusted.`);
	}
	const covering = named.find(({ idPrefix }) => covers(idPrefix, pluginId));
	if (covering === undefined) {
		throw new PluginArchiveError(
			"key_not_for_plugin",
			`The key "${printable(keyId)}" is not trusted for the plugin ${printable(pluginId)}.`,
		);
	}
	return covering;
}

/** Whether a plugin's id is the prefix or sits under it, by whole labels. */
function covers(idPrefix: string, pluginId: string): boolean {
	return pluginId === idPrefix || pluginId.startsWith(`${idPrefix}.`);
}
