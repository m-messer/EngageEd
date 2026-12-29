import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyArchive, type PluginArchive, type TrustedKey } from "../../src/index.js";
import {
	bytesOf,
	expectedSignedText,
	hasControlCharacter,
	KEY_ID,
	newKeyPair,
	refusal,
	sampleManifest,
	signatureFile,
	signedArchive,
} from "../support/archives.js";

const keyPair = newKeyPair();
const trustedKey: TrustedKey = { keyId: KEY_ID, idPrefix: "uk.ac.kcl", publicKey: keyPair.publicKey };

/** A validly signed archive with its files changed after signing. */
function tampered(change: (files: Map<string, Uint8Array>) => void): PluginArchive {
	const archive = signedArchive(keyPair);
	const files = new Map(archive.files);
	change(files);
	return { ...archive, files };
}

/** A validly signed archive with some fields of its `SIGNATURE` replaced. */
function withSignatureFields(fields: Record<string, unknown>): PluginArchive {
	const archive = signedArchive(keyPair);
	const signature = JSON.parse(new TextDecoder().decode(archive.signature)) as Record<string, unknown>;
	return { ...archive, signature: bytesOf(JSON.stringify({ ...signature, ...fields })) };
}

describe("verifyArchive: an archive changed after it was signed (P1)", () => {
	it("accepts the archive as it was signed", () => {
		expect(() => verifyArchive(signedArchive(keyPair), [trustedKey])).not.toThrow();
	});

	it("refuses it with any one byte of any file changed", async () => {
		for (const [name, contents] of signedArchive(keyPair).files) {
			for (let index = 0; index < contents.length; index += 1) {
				const changed = Uint8Array.from(contents);
				changed[index] ^= 1;
				await refusal(() => verifyArchive(tampered((files) => files.set(name, changed)), [trustedKey]), "signature_mismatch");
			}
		}
	});

	it.each<{ change: string; apply: (files: Map<string, Uint8Array>) => void }>([
		{ change: "a chunk added", apply: (files) => files.set("extra.mjs", bytesOf("export {};")) },
		{ change: "an empty file added", apply: (files) => files.set("extra.mjs", new Uint8Array()) },
		{ change: "web.css removed", apply: (files) => files.delete("web.css") },
		{ change: "a chunk removed", apply: (files) => files.delete("Answer-Bx12_z.mjs") },
		{
			change: "a chunk renamed",
			apply: (files) => {
				files.set("Answer-Bx12_y.mjs", files.get("Answer-Bx12_z.mjs") ?? new Uint8Array());
				files.delete("Answer-Bx12_z.mjs");
			},
		},
		{
			change: "two files' contents swapped",
			apply: (files) => {
				const server = files.get("server.mjs") ?? new Uint8Array();
				files.set("server.mjs", files.get("web.mjs") ?? new Uint8Array());
				files.set("web.mjs", server);
			},
		},
		{ change: "a byte added to the end of a file", apply: (files) => files.set("web.css", bytesOf(".sample{}\n")) },
	])("refuses it with $change", async ({ apply }) => {
		await refusal(() => verifyArchive(tampered(apply), [trustedKey]), "signature_mismatch");
	});
});

describe("verifyArchive: whose key (P3)", () => {
	it("refuses every archive when no key is trusted", async () => {
		await refusal(() => verifyArchive(signedArchive(keyPair), []), "unknown_key");
	});

	it("refuses a key id that is not trusted, naming it", async () => {
		const refused = await refusal(
			() => verifyArchive(signedArchive(keyPair), [{ ...trustedKey, keyId: "another-key" }]),
			"unknown_key",
		);

		expect(refused.message).toContain(KEY_ID);
	});

	it("refuses a signature by another key under a trusted key's id", async () => {
		await refusal(() => verifyArchive(signedArchive(newKeyPair()), [trustedKey]), "signature_mismatch");
	});

	it("does not try the other trusted keys when the named one does not match", async () => {
		const impostor = newKeyPair();
		const archive = signedArchive(impostor);
		const keys = [trustedKey, { keyId: "impostor", idPrefix: "org.example", publicKey: impostor.publicKey }];

		await refusal(() => verifyArchive(archive, keys), "signature_mismatch");
	});

	it("finds the named key among several", () => {
		const keys = [{ keyId: "another-key", idPrefix: "org.example", publicKey: newKeyPair().publicKey }, trustedKey];

		expect(() => verifyArchive(signedArchive(keyPair), keys)).not.toThrow();
	});

	it.each([
		{ id: "uk.ac.kcl.sample", idPrefix: "uk.ac.kcl" },
		{ id: "uk.ac.kcl.sample", idPrefix: "uk.ac.kcl.sample" },
		{ id: "uk.ac.kcl.maths.sample", idPrefix: "uk.ac.kcl" },
	])("lets a key for $idPrefix sign $id", ({ id, idPrefix }) => {
		const archive = signedArchive(keyPair, { ...sampleManifest, id });

		expect(() => verifyArchive(archive, [{ ...trustedKey, idPrefix }])).not.toThrow();
	});

	it.each([
		{ id: "uk.ac.kclevil.x", idPrefix: "uk.ac.kcl" },
		{ id: "uk.ac.kcl", idPrefix: "uk.ac.kcl.sample" },
		{ id: "org.uk.ac.kcl.sample", idPrefix: "uk.ac.kcl" },
		{ id: "uk.ac.ucl.sample", idPrefix: "uk.ac.kcl" },
		{ id: "uk.ac.kcl.sample", idPrefix: "" },
	])("refuses $id signed by a key for '$idPrefix', naming the plugin", async ({ id, idPrefix }) => {
		const archive = signedArchive(keyPair, { ...sampleManifest, id });

		const refused = await refusal(() => verifyArchive(archive, [{ ...trustedKey, idPrefix }]), "key_not_for_plugin");

		expect(refused.message).toContain(id);
	});
});

describe("verifyArchive: the algorithm (P3)", () => {
	it.each(["ml-dsa-65", "ed25519+ml-dsa-65"])("refuses the reserved %s by name", async (alg) => {
		// As long as an ML-DSA-65 signature is, so the length of an Ed25519 one is not what refuses it.
		const archive = withSignatureFields({ alg, sig: Buffer.alloc(3309).toString("base64") });

		const refused = await refusal(() => verifyArchive(archive, [trustedKey]), "reserved_algorithm");

		expect(refused.message).toContain(alg);
	});

	it.each(["rsa", "none", "Ed25519", ""])("refuses the unknown algorithm %j", async (alg) => {
		await refusal(() => verifyArchive(withSignatureFields({ alg }), [trustedKey]), "unknown_algorithm");
	});
});

describe("verifyArchive: a malformed SIGNATURE (P3)", () => {
	it.each(["", "{", "null", "[]", '"ed25519"'])("refuses one whose text is %j", async (text) => {
		const archive = { ...signedArchive(keyPair), signature: bytesOf(text) };

		await refusal(() => verifyArchive(archive, [trustedKey]), "malformed_signature");
	});

	const valid = Buffer.alloc(64, 1).toString("base64");

	it.each<{ problem: string; fields: Record<string, unknown> }>([
		{ problem: "another format", fields: { format: 2 } },
		{ problem: "its format as text", fields: { format: "1" } },
		{ problem: "no format", fields: { format: undefined } },
		{ problem: "no algorithm", fields: { alg: undefined } },
		{ problem: "an algorithm that is not text", fields: { alg: ["ed25519"] } },
		{ problem: "no key id", fields: { keyId: undefined } },
		{ problem: "an empty key id", fields: { keyId: "" } },
		{ problem: "no signature", fields: { sig: undefined } },
		{ problem: "an empty signature", fields: { sig: "" } },
		{ problem: "a signature that is too short", fields: { sig: Buffer.alloc(63).toString("base64") } },
		{ problem: "a signature that is too long", fields: { sig: Buffer.alloc(65).toString("base64") } },
		{ problem: "a signature that is not base64", fields: { sig: `!${valid.slice(1)}` } },
		{ problem: "a field it should not have", fields: { comment: "trust me" } },
	])("refuses one with $problem", async ({ fields }) => {
		await refusal(() => verifyArchive(withSignatureFields(fields), [trustedKey]), "malformed_signature");
	});
});

describe("verifyArchive: a trusted key it cannot use", () => {
	it("refuses a public key that is not one", async () => {
		const publicKey = Buffer.from("not a key").toString("base64");

		await refusal(() => verifyArchive(signedArchive(keyPair), [{ ...trustedKey, publicKey }]), "invalid_key");
	});

	it("refuses a key of another kind, whatever it signed", async () => {
		// Node would check this with the key's own algorithm if it were only told to verify.
		const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const archive = signedArchive(keyPair);
		const sig = sign("sha256", expectedSignedText(archive.files), rsa.privateKey).toString("base64");
		const publicKey = rsa.publicKey.export({ format: "der", type: "spki" }).toString("base64");

		await refusal(() => verifyArchive(archive, [{ ...trustedKey, publicKey }]), "invalid_key");
		await refusal(
			() => verifyArchive({ ...archive, signature: signatureFile({ sig }) }, [{ ...trustedKey, publicKey }]),
			"malformed_signature",
		);
	});
});

describe("verifyArchive: messages are safe to print", () => {
	const escape = "\u001b[2J\r\n";

	it("does not repeat control characters from the key id", async () => {
		const refused = await refusal(
			() => verifyArchive(withSignatureFields({ keyId: `key${escape}` }), [trustedKey]),
			"unknown_key",
		);

		expect(hasControlCharacter(refused.message)).toBe(false);
	});

	it("does not repeat control characters from the algorithm", async () => {
		const refused = await refusal(
			() => verifyArchive(withSignatureFields({ alg: `rsa${escape}` }), [trustedKey]),
			"unknown_algorithm",
		);

		expect(hasControlCharacter(refused.message)).toBe(false);
	});
});
