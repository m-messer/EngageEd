/**
 * The key the live install spec signs the sample plugin with (ADR-016). The
 * spec reads a private key file that `engageed-plugin keygen` wrote, never
 * one from the repository, and the stack must list its public key in
 * PLUGIN_TRUSTED_KEYS for the sample's id.
 *
 * Run on its own, with E2E_PLUGIN_KEY_FILE and E2E_PLUGIN_KEY_ID set, it
 * prints the PLUGIN_TRUSTED_KEYS entry for that key, so CI can trust a key it
 * has just made before it starts the stack. It imports nothing of this
 * package, so Node runs it as it is.
 */

import { createPrivateKey, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The sample plugin's id, which the trusted key's prefix must cover. */
export const SAMPLE_PLUGIN_ID = "org.example.rating";

/** The public key of a private key file as keygen writes it (base64 PKCS8 DER), in base64 SPKI DER as PLUGIN_TRUSTED_KEYS lists it. */
export function publicKeyOfKeyFile(keyFile: string): string {
	const privateKey = createPrivateKey({ key: Buffer.from(readFileSync(keyFile, "utf8").trim(), "base64"), format: "der", type: "pkcs8" });
	return createPublicKey(privateKey).export({ format: "der", type: "spki" }).toString("base64");
}

/** The PLUGIN_TRUSTED_KEYS entry that trusts this key for the sample plugin. */
export function trustedKeyEntry(keyId: string, keyFile: string): string {
	return [keyId, SAMPLE_PLUGIN_ID, publicKeyOfKeyFile(keyFile)].join(":");
}

/** Whether a PLUGIN_TRUSTED_KEYS value trusts this key for the sample plugin, under its id or a prefix of it. */
export function trustsKeyForSample(trustedKeys: string, keyId: string, keyFile: string): boolean {
	const publicKey = publicKeyOfKeyFile(keyFile);
	return trustedKeys.split(",").some((entry) => {
		const [listedId, prefix, listedKey] = entry.trim().split(":");
		const coversSample = prefix === SAMPLE_PLUGIN_ID || SAMPLE_PLUGIN_ID.startsWith(`${prefix}.`);
		return listedId === keyId && listedKey === publicKey && coversSample;
	});
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
	const keyFile = process.env.E2E_PLUGIN_KEY_FILE ?? "";
	if (keyFile === "") {
		process.stderr.write("Set E2E_PLUGIN_KEY_FILE to the private key file that engageed-plugin keygen wrote.\n");
		process.exitCode = 1;
	} else {
		process.stdout.write(`${trustedKeyEntry(process.env.E2E_PLUGIN_KEY_ID ?? "e2e", keyFile)}\n`);
	}
}
