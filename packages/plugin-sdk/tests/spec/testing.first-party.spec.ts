import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { FIRST_PARTY_TYPES } from "../../src/index.js";
import { shortClaimingFirstPartyType } from "../../src/testing.js";

/**
 * The fixtures name a first-party type only through `FIRST_PARTY_TYPES`, so
 * the scan that keeps type names out of core (retire-unions) needs no
 * exemption for them.
 */
describe("the fixtures and the first-party types", () => {
	it("give shortClaimingFirstPartyType a type from FIRST_PARTY_TYPES", () => {
		expect(Object.values(FIRST_PARTY_TYPES)).toContain(shortClaimingFirstPartyType.type);
	});

	it("never spell a first-party type as a string literal", async () => {
		const source = await readFile(new URL("../../src/testing.ts", import.meta.url), "utf8");

		for (const firstPartyType of Object.values(FIRST_PARTY_TYPES)) {
			expect(source).not.toMatch(new RegExp(`["'\`]${firstPartyType}["'\`]`));
		}
	});
});
