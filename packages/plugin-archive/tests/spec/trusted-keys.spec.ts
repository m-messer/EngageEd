import { describe, expect, it } from "vitest";
import { verifyArchive } from "../../src/index.js";
import { KEY_ID, newKeyPair, refusal, sampleManifest, signedArchive } from "../support/archives.js";

const keyPair = newKeyPair();

describe("verifyArchive: one key trusted for two prefixes", () => {
	const trustedKeys = [
		{ keyId: KEY_ID, idPrefix: "org.example", publicKey: keyPair.publicKey },
		{ keyId: KEY_ID, idPrefix: "uk.ac.kcl", publicKey: keyPair.publicKey },
	];

	it("signs plugins under either", () => {
		for (const id of ["org.example.maths.sample", "uk.ac.kcl.sample"]) {
			const archive = signedArchive(keyPair, { ...sampleManifest, id });

			expect(() => verifyArchive(archive, trustedKeys)).not.toThrow();
		}
	});

	it("signs no plugin outside both", async () => {
		const archive = signedArchive(keyPair, { ...sampleManifest, id: "uk.ac.ucl.sample" });

		await refusal(() => verifyArchive(archive, trustedKeys), "key_not_for_plugin");
	});
});
