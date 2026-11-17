import { randomBytes } from "node:crypto";
import * as argon2 from "argon2";

export type PasswordHasher = {
	hash(password: string): Promise<string>;
	/**
	 * Whether `password` matches `hash`. With no hash (an unknown account) it
	 * still runs a full verification against a dummy hash and returns false,
	 * so the response time does not reveal whether the account exists.
	 */
	verify(hash: string | undefined, password: string): Promise<boolean>;
	/** Whether `hash` was made with other parameters than this hasher's, and should be redone. */
	needsRehash(hash: string): boolean;
};

export type Argon2Parameters = {
	/** KiB. */
	memoryCost: number;
	timeCost: number;
	parallelism: number;
};

/**
 * The OWASP Password Storage Cheat Sheet's argon2id baseline: 19 MiB, two
 * iterations, one lane. Hashes record their own parameters, so raising these
 * later still verifies existing hashes.
 */
export const OWASP_ARGON2ID: Argon2Parameters = {
	memoryCost: 19_456,
	timeCost: 2,
	parallelism: 1,
};

/** Hashes with argon2id. Pass cheaper `parameters` in tests only. */
export function createPasswordHasher(parameters: Argon2Parameters = OWASP_ARGON2ID): PasswordHasher {
	const options: argon2.HashOptions = { type: argon2.argon2id, ...parameters };
	let dummy: Promise<string> | undefined;

	// A hash of a random secret with the same parameters, made on first use.
	function dummyHash(): Promise<string> {
		dummy ??= argon2.hash(randomBytes(32).toString("base64url"), options);
		return dummy;
	}

	return {
		hash: (password) => argon2.hash(password, options),
		needsRehash(hash) {
			try {
				// Also true for a hash that is not argon2id (needsRehash compares the version and parameters only).
				return !hash.startsWith("$argon2id$") || argon2.needsRehash(hash, parameters);
			} catch {
				return false;
			}
		},
		async verify(hash, password) {
			if (hash === undefined) {
				await argon2.verify(await dummyHash(), password);
				return false;
			}
			try {
				return await argon2.verify(hash, password);
			} catch {
				// A malformed stored hash fails closed.
				return false;
			}
		},
	};
}
