import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { FIRST_PARTY_TYPES } from "../../src/index.js";
import { shortClaimingMcq } from "../../src/testing.js";

/**
 * The fixtures name a first-party type only through `FIRST_PARTY_TYPES`, so
 * the scan that keeps type names out of core (retire-unions) needs no
 * exemption for them.
 */
describe("the fixtures and the first-party types", () => {
	it("give shortClaimingMcq the multiple choice plugin's type from FIRST_PARTY_TYPES", () => {
		expect(shortClaimingMcq.type).toBe(FIRST_PARTY_TYPES["io.github.m-messer.engageed.mcq"]);
	});

	it("never spell a first-party type as a string literal", async () => {
		const source = await readFile(new URL("../../src/testing.ts", import.meta.url), "utf8");

		for (const firstPartyType of Object.values(FIRST_PARTY_TYPES)) {
			expect(source).not.toMatch(new RegExp(`["'\`]${firstPartyType}["'\`]`));
		}
	});
});
