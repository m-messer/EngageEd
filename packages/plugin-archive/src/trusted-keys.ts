import { pluginIdSchema } from "@engageed/plugin-sdk";
import { publicKeyOf, type TrustedKey } from "./keys.js";

/**
 * Reads PLUGIN_TRUSTED_KEYS (ADR-016), for every process that loads plugins.
 * It lists entries between commas, each a key id, a plugin id prefix and a
 * public key between colons. Empty text trusts nobody.
 *
 * A mistake stops the process, since the operator would otherwise only see
 * every archive refused. The message gives the entry's place and none of its
 * fields: with two of them swapped, a key would be where an id goes.
 */
export function parseTrustedKeys(text: string): TrustedKey[] {
	if (text === "") {
		return [];
	}
	const keyIds = new Set<string>();
	return text.split(",").map((entry, index) => {
		const refuse = (reason: string): never => {
			throw new Error(`Invalid environment variables: PLUGIN_TRUSTED_KEYS (entry ${index + 1} ${reason})`);
		};
		const fields = entry.trim().split(":");
		if (fields.length !== 3) {
			return refuse("is not a key id, a plugin id prefix and a public key, separated by colons");
		}
		const [keyId, idPrefix, publicKey] = fields;
		if (keyId === "" || keyId.trim() !== keyId) {
			return refuse("has no key id, or one with spaces around it");
		}
		if (!isIdPrefix(idPrefix)) {
			return refuse("has a prefix that no plugin id can start with");
		}
		if (!isPublicKey(publicKey)) {
			return refuse("has no Ed25519 public key in base64, as engageed-plugin keygen prints it");
		}
		if (keyIds.has(keyId)) {
			return refuse("lists a key id twice; a publisher with two prefixes needs two key ids");
		}
		keyIds.add(keyId);
		return { keyId, idPrefix, publicKey };
	});
}

/** Whether some plugin's id is the prefix or sits under it, by whole labels. */
function isIdPrefix(prefix: string): boolean {
	return [prefix, `${prefix}.any.plugin`].some((id) => pluginIdSchema.safeParse(id).success);
}

/** Whether text is an Ed25519 public key exactly as it is written. Node's decoders skip what they do not know and what follows a key. */
function isPublicKey(publicKey: string): boolean {
	try {
		const key = publicKeyOf({ keyId: "", idPrefix: "", publicKey });
		return key.export({ format: "der", type: "spki" }).toString("base64") === publicKey;
	} catch {
		return false;
	}
}
