/** Why an archive was refused, one code for each thing an operator would act on differently. */
export type PluginArchiveErrorCode =
	/** The bytes are not a whole gzipped tar: another format, damaged or cut short. */
	| "unreadable"
	/** Unpacked, the archive is over the size limit, or it holds too many files. */
	| "too_large"
	/** An entry is a link, a folder or anything else that is not a plain file. */
	| "not_a_file"
	/** A file's name is not one an archive may hold, a path included. */
	| "unexpected_file"
	/** Two entries have the same name. */
	| "duplicate_file"
	/** A file every archive must hold is not there. */
	| "missing_file"
	/** `manifest.json` is not JSON, or not a plugin's manifest. */
	| "invalid_manifest"
	/** `SIGNATURE` is not JSON of the expected form. */
	| "malformed_signature"
	/** `SIGNATURE` names an algorithm kept for later, which this version cannot check. */
	| "reserved_algorithm"
	/** `SIGNATURE` names an algorithm EngageEd does not know. */
	| "unknown_algorithm"
	/** No trusted key has the signature's key id. */
	| "unknown_key"
	/** The key is trusted, but not for this plugin's id. */
	| "key_not_for_plugin"
	/** The signature is not this key's over these files. */
	| "signature_mismatch"
	/** A key given to sign or verify with is not an Ed25519 key in the expected encoding. */
	| "invalid_key";

/**
 * An archive cannot be read, signed or trusted. The message is a sentence for
 * the operator: it holds no key, and no control characters from the archive.
 */
export class PluginArchiveError extends Error {
	readonly code: PluginArchiveErrorCode;

	constructor(code: PluginArchiveErrorCode, message: string) {
		super(message);
		this.name = "PluginArchiveError";
		this.code = code;
	}
}
