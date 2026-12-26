import type { PluginManifest } from "@engageed/plugin-sdk";

export * from "./errors.js";

/** An archive's files by name. */
export type ArchiveFiles = ReadonlyMap<string, Uint8Array>;

/** An archive as read: its shape has been checked, its signature has not. */
export interface PluginArchive {
	manifest: PluginManifest;
	/** Every file but `SIGNATURE`, by name. */
	files: ArchiveFiles;
	/** The bytes of `SIGNATURE`, which verifying parses. */
	signature: Uint8Array;
}

export interface ReadArchiveLimits {
	/** The most bytes the archive may unpack to, counted while unpacking. */
	maxUnpackedBytes?: number;
}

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

/** Packs files, `SIGNATURE` among them, as a gzipped tar. */
export async function packArchive(files: ArchiveFiles): Promise<Uint8Array> {
	throw new Error("packArchive is not implemented");
}

/** Unpacks an archive and checks its shape. It does not check the signature. */
export async function readArchive(bytes: Uint8Array, limits?: ReadArchiveLimits): Promise<PluginArchive> {
	throw new Error("readArchive is not implemented");
}

/** The exact bytes a signature covers. */
export function signedText(files: ArchiveFiles): Uint8Array {
	throw new Error("signedText is not implemented");
}

/** Signs files and gives the bytes of their `SIGNATURE` file. */
export function signFiles(files: ArchiveFiles, key: SigningKey): Uint8Array {
	throw new Error("signFiles is not implemented");
}

/** Throws unless a trusted key that covers the plugin's id signed exactly these files. */
export function verifyArchive(archive: PluginArchive, trustedKeys: readonly TrustedKey[]): void {
	throw new Error("verifyArchive is not implemented");
}

/** Makes a new key pair to sign with. */
export function generateKeyPair(): KeyPair {
	throw new Error("generateKeyPair is not implemented");
}
