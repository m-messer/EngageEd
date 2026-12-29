import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { PluginArchiveError } from "./errors.js";
import { printable } from "./text.js";

/** An Ed25519 key pair, each key the base64 of its DER encoding: PKCS8 for the private key, SPKI for the public one. */
export interface KeyPair {
	privateKey: string;
	publicKey: string;
}

/** The key an archive is signed with, and the id operators trust it by. */
export interface SigningKey {
	keyId: string;
	privateKey: string;
}

/** A publisher's key the operator trusts, for plugins whose id is the prefix or sits under it. */
export interface TrustedKey {
	keyId: string;
	idPrefix: string;
	publicKey: string;
}

/** Makes a new key pair to sign with. */
export function generateKeyPair(): KeyPair {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519", {
		privateKeyEncoding: { format: "der", type: "pkcs8" },
		publicKeyEncoding: { format: "der", type: "spki" },
	});
	return { privateKey: privateKey.toString("base64"), publicKey: publicKey.toString("base64") };
}

export function privateKeyOf({ keyId, privateKey }: SigningKey): KeyObject {
	return ed25519Key(`The private key "${printable(keyId)}"`, () =>
		createPrivateKey({ key: Buffer.from(privateKey, "base64"), format: "der", type: "pkcs8" }),
	);
}

export function publicKeyOf({ keyId, publicKey }: TrustedKey): KeyObject {
	return ed25519Key(`The trusted key "${printable(keyId)}"`, () =>
		createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" }),
	);
}

/**
 * Reads a key and checks its kind, since Node would otherwise sign or verify
 * with whatever algorithm the key is for. Node's own error is dropped, so
 * nothing of the key can reach a message.
 */
function ed25519Key(description: string, read: () => KeyObject): KeyObject {
	let key: KeyObject | undefined;
	try {
		key = read();
	} catch {
		key = undefined;
	}
	if (key?.asymmetricKeyType !== "ed25519") {
		throw new PluginArchiveError("invalid_key", `${description} is not an Ed25519 key in base64 DER.`);
	}
	return key;
}
