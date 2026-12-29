import { createPrivateKey, createPublicKey, verify } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { generateKeyPair, packArchive, readArchive, signedText, signFiles, verifyArchive } from "../../src/index.js";
import {
	archiveOf,
	bytesOf,
	KEY_ID,
	newKeyPair,
	refusal,
	sampleEntries,
	sampleFiles,
	sampleManifest,
	textOf,
} from "../support/archives.js";

/** Each file's bytes as base64, so maps of different byte array classes compare by content. */
function contentsOf(files: ReadonlyMap<string, Uint8Array>): Record<string, string> {
	return Object.fromEntries([...files].map(([name, contents]) => [name, Buffer.from(contents).toString("base64")]));
}

describe("an archive signed, packed, read and verified (P1)", () => {
	it("comes back with the same manifest and files, and verifies", async () => {
		const keyPair = generateKeyPair();
		const files = sampleFiles();
		// Every byte value, and more than one stream chunk of them, so text decoding or a dropped chunk would show.
		files.set("web.mjs", Uint8Array.from({ length: 300_000 }, (_, index) => index % 256));
		const signature = signFiles(files, { keyId: KEY_ID, privateKey: keyPair.privateKey });

		const archive = await readArchive(await packArchive(new Map([...files, ["SIGNATURE", signature]])));

		expect(archive.manifest).toEqual(sampleManifest);
		expect(contentsOf(archive.files)).toEqual(contentsOf(files));
		expect(textOf(archive.signature)).toBe(textOf(signature));
		expect(() =>
			verifyArchive(archive, [{ keyId: KEY_ID, idPrefix: "uk.ac.kcl", publicKey: keyPair.publicKey }]),
		).not.toThrow();
	});

	it("is a gzipped tar", async () => {
		const packed = await packArchive(new Map([...sampleFiles(), ["SIGNATURE", bytesOf("{}")]]));

		const tar = gunzipSync(packed);
		expect(tar.length % 512).toBe(0);
		expect(tar.subarray(257, 262).toString("latin1")).toBe("ustar");
	});

	it("is refused once repacked with a changed file under the old signature", async () => {
		const keyPair = newKeyPair();
		const files = sampleFiles();
		const signature = signFiles(files, { keyId: KEY_ID, privateKey: keyPair.privateKey });
		files.set("server.mjs", bytesOf("export default 9;"));

		const archive = await readArchive(await packArchive(new Map([...files, ["SIGNATURE", signature]])));

		await refusal(
			() => verifyArchive(archive, [{ keyId: KEY_ID, idPrefix: "uk.ac.kcl", publicKey: keyPair.publicKey }]),
			"signature_mismatch",
		);
	});

	it("reads an archive another tar wrote, and leaves SIGNATURE out of its files", async () => {
		const archive = await readArchive(await archiveOf(sampleEntries()));

		expect(archive.manifest).toEqual(sampleManifest);
		expect(contentsOf(archive.files)).toEqual(contentsOf(sampleFiles()));
		expect(archive.files.has("SIGNATURE")).toBe(false);
	});

	it("reads an archive whose files are in another order", async () => {
		const archive = await readArchive(await archiveOf(sampleEntries().reverse()));

		expect(contentsOf(archive.files)).toEqual(contentsOf(sampleFiles()));
	});
});

describe("signedText (P1)", () => {
	// The hashes were computed with sha256sum. The order is by code unit, which
	// differs from a dictionary's: capitals first, and "-", ".", "_" as themselves.
	const literal =
		"engageed-plugin-archive-v1\n" +
		"e83189db38554920ea572093f9ad32facf682f28ccecdac085c1511735a2b492 6 Upper.mjs\n" +
		"489a79c017e1b6693a256c1280c86874a7b954c378705b60ccbce68fc09917af 26 manifest.json\n" +
		"4ad28e4a6461bd64b920f72f86c0d16edc544c4a1f26060518ebb900025d496a 7 server.mjs\n" +
		"4a1425fb22756b2606dc4e15a74a5875154ccf5254a58869449054da0166c1f5 6 web-chunk.mjs\n" +
		"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 0 web.css\n" +
		"7b49b9e063bd91a4f9252b413261f5557b9c570aa61516989499f64a62dbcdd6 6 web.mjs\n" +
		"4ded89b3f9f03689b7032b92a091e742e1205e2a54277e52b32498d9fcdf3642 4 web_view.mjs\n";

	const files = new Map([
		["web_view.mjs", bytesOf("web\n")],
		["web.mjs", bytesOf("café\n")],
		["web.css", new Uint8Array()],
		["SIGNATURE", bytesOf("not signed over itself")],
		["server.mjs", bytesOf("server\n")],
		["web-chunk.mjs", bytesOf("chunk\n")],
		["Upper.mjs", bytesOf("upper\n")],
		["manifest.json", bytesOf('{"id":"uk.ac.kcl.sample"}\n')],
	]);

	it("is exactly the format line and a line for each file, in code unit order, without SIGNATURE", () => {
		expect(textOf(signedText(files))).toBe(literal);
	});

	it("does not depend on the order the files are given in", () => {
		expect(textOf(signedText(new Map([...files].reverse())))).toBe(literal);
	});
});

describe("signFiles (P1)", () => {
	it("gives a SIGNATURE whose signature Node verifies over the signed text", () => {
		const keyPair = newKeyPair();
		const files = new Map([["manifest.json", bytesOf('{"id":"uk.ac.kcl.sample"}\n')]]);

		const signature = JSON.parse(textOf(signFiles(files, { keyId: KEY_ID, privateKey: keyPair.privateKey })));

		expect(signature).toEqual({ format: 1, alg: "ed25519", keyId: KEY_ID, sig: expect.any(String) });
		const publicKey = createPublicKey({ key: Buffer.from(keyPair.publicKey, "base64"), format: "der", type: "spki" });
		const text = bytesOf(
			"engageed-plugin-archive-v1\n489a79c017e1b6693a256c1280c86874a7b954c378705b60ccbce68fc09917af 26 manifest.json\n",
		);
		expect(Buffer.from(signature.sig, "base64").toString("base64")).toBe(signature.sig);
		expect(verify(null, text, publicKey, Buffer.from(signature.sig, "base64"))).toBe(true);
	});

	it("refuses a private key it cannot use, without repeating it", async () => {
		const notAKey = Buffer.from("this is not a private key").toString("base64");

		const refused = await refusal(() => signFiles(sampleFiles(), { keyId: KEY_ID, privateKey: notAKey }), "invalid_key");

		expect(refused.message).not.toContain(notAKey);
	});
});

describe("generateKeyPair", () => {
	it("gives a matching Ed25519 pair, as base64 of PKCS8 and SPKI DER", () => {
		const { privateKey, publicKey } = generateKeyPair();

		const privateObject = createPrivateKey({ key: Buffer.from(privateKey, "base64"), format: "der", type: "pkcs8" });
		expect(privateObject.asymmetricKeyType).toBe("ed25519");
		expect(createPublicKey(privateObject).export({ format: "der", type: "spki" }).toString("base64")).toBe(publicKey);
	});

	it("gives a new pair each time", () => {
		expect(generateKeyPair().privateKey).not.toBe(generateKeyPair().privateKey);
	});
});
