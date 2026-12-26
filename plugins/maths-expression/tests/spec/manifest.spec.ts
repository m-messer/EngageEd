import { createQuestionRegistry, FIRST_PARTY_TYPES, pluginManifestSchema } from "@engageed/plugin-sdk";
import { describe, expect, it } from "vitest";
import { serverPlugin, sharedPlugin } from "../support/plugin.js";

/*
 * F14, slice first-party (F1): the mathsExpression plugin is its own workspace, with the
 * first-party manifest, its question type from FIRST_PARTY_TYPES, and content
 * version 1 (the version every stored first-party question has).
 */

const ID = "io.github.m-messer.engageed.maths-expression";
const TYPE = "mathsExpression";

describe("the mathsExpression plugin's manifest (F1)", () => {
	it("has the first-party id, which FIRST_PARTY_TYPES maps to its type", () => {
		expect(sharedPlugin().manifest.id).toBe(ID);
		expect(FIRST_PARTY_TYPES[ID]).toBe(TYPE);
	});

	it("parses with the manifest schema", () => {
		const result = pluginManifestSchema.safeParse(sharedPlugin().manifest);

		expect(result.success).toBe(true);
	});

	it("requires plugin contract ^1.0.0, is AGPL-3.0-or-later and stable", () => {
		const { manifest } = sharedPlugin();

		expect(manifest.requires).toBe("^1.0.0");
		expect(manifest.licence).toBe("AGPL-3.0-or-later");
		expect(manifest.maturity).toBe("stable");
	});

	it("names its publisher and has a semantic version", () => {
		const { manifest } = sharedPlugin();

		expect(manifest.publisher.trim()).not.toBe("");
		expect(manifest.version).toMatch(/^\d+\.\d+\.\d+/);
	});
});

describe("the mathsExpression plugin's type and content version (F1)", () => {
	it("has the short first-party type, not its id", () => {
		expect(sharedPlugin().type).toBe(TYPE);
	});

	it("stores content at version 1", () => {
		expect(sharedPlugin().shared.contentVersion).toBe(1);
	});

	it("has no upgrade steps, as it has only one content version", () => {
		const upgrades = sharedPlugin().shared.upgrades ?? {};

		expect(Object.keys(upgrades)).toEqual([]);
	});
});

describe("the mathsExpression plugin's server entry (F1)", () => {
	it("carries the same manifest, type and shared part as the shared entry", () => {
		const server = serverPlugin();

		expect(server.manifest).toEqual(sharedPlugin().manifest);
		expect(server.type).toBe(TYPE);
		expect(server.shared.contentVersion).toBe(1);
	});

	it("installs in a registry on its own", () => {
		const registry = createQuestionRegistry([serverPlugin()]);

		expect(registry.plugins.map((plugin) => plugin.type)).toEqual([TYPE]);
	});

	it("is a checked type", () => {
		const registry = createQuestionRegistry([serverPlugin()]);

		expect(registry.isChecked(TYPE)).toBe(true);
	});
});
