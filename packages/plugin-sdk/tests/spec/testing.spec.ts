import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { FIRST_PARTY_TYPES, pluginManifestSchema } from "../../src/index.js";
import {
	SHORT_CHECKED_TYPE,
	SHORT_TYPE,
	shortCheckedPlugin,
	shortCheckedWithBadEnvName,
	shortClaimingFirstPartyType,
	shortPlugin,
	shortRequiringNextApi,
	shortWithAnotherType,
	shortWithBadId,
	shortWithBadRequires,
	shortWithBadVersion,
	shortWithFractionalContentVersion,
	shortWithoutPublisher,
	shortWithoutUpgrades,
	shortWithUpgradeGap,
	shortWithZeroContentVersion,
} from "../../src/testing.js";

/**
 * The fixtures themselves (R7). They are test support, complete before the
 * registry is built, so these tests pass already; they keep the fixtures
 * honest for the registry tests and the later slices that use them.
 */

describe("the shortPlugin fixture (R7)", () => {
	it("is a third-party plugin whose type is its id, org.example.short", () => {
		expect(shortPlugin.type).toBe("org.example.short");
		expect(shortPlugin.manifest.id).toBe(SHORT_TYPE);
		expect(FIRST_PARTY_TYPES[SHORT_TYPE]).toBeUndefined();
		expect(pluginManifestSchema.safeParse(shortPlugin.manifest).success).toBe(true);
	});

	it("is at content version 2 with one upgrade step, from version 1", () => {
		expect(shortPlugin.shared.contentVersion).toBe(2);
		expect(Object.keys(shortPlugin.shared.upgrades ?? {})).toEqual(["1"]);
		expect(shortPlugin.shared.upgrades?.[1]?.({ answer: "Paris" })).toEqual({ answers: ["Paris"] });
	});

	it("has no checker part", () => {
		expect("checked" in shortPlugin).toBe(false);
	});

	it("stores what the instructor sent and shows a student none of the accepted answers", () => {
		const stored = shortPlugin.server.toStoredContent({ answers: ["Paris"] }, undefined);

		expect(stored).toEqual({ answers: ["Paris"] });
		expect(shortPlugin.server.toStudentContent(stored)).toEqual({});
		expect(() => shortPlugin.server.validateAnswer(stored, { text: "Lyon" })).not.toThrow();
	});

	it("gives a verdict and tallies answers ignoring case", () => {
		const content = { answers: ["Paris"] };

		expect(shortPlugin.shared.feedbackFor(content, { text: "PARIS" }, null, [])).toEqual({
			verdict: "correct",
			feedback: { acceptedAnswers: ["Paris"] },
		});
		expect(
			shortPlugin.shared.summarise(
				content,
				[
					{ answer: { text: "Paris" }, evaluation: null },
					{ answer: { text: "paris" }, evaluation: null },
				],
				[],
			),
		).toEqual({ answers: [{ text: "Paris", count: 2 }] });
	});
});

describe("the shortCheckedPlugin fixture (R7)", () => {
	it("has its own type and a checker part whose envName is SHORT", () => {
		expect(shortCheckedPlugin.type).toBe(SHORT_CHECKED_TYPE);
		expect(shortCheckedPlugin.manifest.id).toBe(SHORT_CHECKED_TYPE);
		expect(shortCheckedPlugin.checked?.envName).toBe("SHORT");
	});

	it("checks a student's answer against the accepted answers", () => {
		const request = shortCheckedPlugin.checked?.toCheckRequest({ answers: ["Paris", "Lutetia"] }, { text: "paris" });

		expect(request).toEqual({ references: ["Paris", "Lutetia"], response: "paris", settings: {} });
	});
});

describe("the malformed fixtures (R7)", () => {
	it("each differ from shortPlugin in the one thing they are named for", () => {
		expect(pluginManifestSchema.safeParse(shortWithBadId.manifest).success).toBe(false);
		expect(pluginManifestSchema.safeParse(shortWithoutPublisher.manifest).success).toBe(false);
		expect(pluginManifestSchema.safeParse(shortWithBadVersion.manifest).success).toBe(false);
		expect(shortRequiringNextApi.manifest.requires).toBe("^2.0.0");
		expect(shortWithBadRequires.manifest.requires).toBe("whenever");
		expect(shortClaimingFirstPartyType.type).toBe("mcq");
		expect(shortWithAnotherType.type).not.toBe(shortWithAnotherType.manifest.id);
		expect(shortWithZeroContentVersion.shared.contentVersion).toBe(0);
		expect(Number.isInteger(shortWithFractionalContentVersion.shared.contentVersion)).toBe(false);
		expect(shortWithUpgradeGap.shared.contentVersion).toBe(3);
		expect(shortWithUpgradeGap.shared.upgrades?.[2]).toBeUndefined();
		expect(shortWithoutUpgrades.shared.upgrades).toBeUndefined();
		expect(shortCheckedWithBadEnvName.checked?.envName).toBe("short-checker");
	});

	it("keep a manifest that parses wherever the manifest is not what they get wrong", () => {
		for (const plugin of [
			shortRequiringNextApi,
			shortWithBadRequires,
			shortClaimingFirstPartyType,
			shortWithAnotherType,
			shortWithZeroContentVersion,
			shortWithFractionalContentVersion,
			shortWithUpgradeGap,
			shortWithoutUpgrades,
			shortCheckedWithBadEnvName,
		]) {
			expect(pluginManifestSchema.safeParse(plugin.manifest).success).toBe(true);
		}
	});
});

describe("@engageed/plugin-sdk/testing (R7)", () => {
	it("is an entry of the package, built from src/testing.ts", async () => {
		// Importing the package by its own name trips TypeScript's project-root check here, so the entry is read from the manifest.
		const packageJson = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as {
			exports: Record<string, { types: string; default: string }>;
		};

		expect(packageJson.exports["./testing"]).toEqual({ types: "./dist/testing.d.ts", default: "./dist/testing.js" });
	});
});
