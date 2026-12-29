import { describe, expect, it } from "vitest";
import { parseTrustedKeys } from "../../src/index.js";
import { newKeyPair } from "../support/archives.js";

/* What the API's config specs do not cover of reading PLUGIN_TRUSTED_KEYS. */

const { publicKey } = newKeyPair();

describe("parseTrustedKeys", () => {
	it("gives no keys for empty text", () => {
		expect(parseTrustedKeys("")).toEqual([]);
	});

	it("takes a whole plugin id as a prefix, however long an id may be", () => {
		const idPrefix = `org.example.${"a".repeat(108)}`;

		expect(parseTrustedKeys(`example-2026:${idPrefix}:${publicKey}`)).toEqual([{ keyId: "example-2026", idPrefix, publicKey }]);
	});

	it("refuses a key with bytes after its end, though they are in base64", () => {
		const longer = Buffer.concat([Buffer.from(publicKey, "base64"), Buffer.from("more")]).toString("base64");

		expect(() => parseTrustedKeys(`example-2026:org.example:${longer}`)).toThrow("entry 1");
	});
});
