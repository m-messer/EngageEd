import { createQuestionRegistry, pluginManifestSchema } from "@engageed/plugin-sdk";
import { describe, expect, it } from "vitest";
import { serverPlugin, sharedPlugin } from "../support/plugin.js";

/*
 * F16 (AC10): the plugin is its own workspace, with its manifest, its id as
 * its question type (ADR-015) and content version 1.
 */

const ID = "io.github.m-messer.engageed.short-answer";

describe("the short answer plugin's manifest", () => {
	it("has its reverse domain name id", () => {
		expect(sharedPlugin().manifest.id).toBe(ID);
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
		expect(manifest.version.split(".")).toHaveLength(3);
	});
});

describe("the short answer plugin's type and content version", () => {
	it("has its id as its type", () => {
		expect(sharedPlugin().type).toBe(ID);
	});

	it("stores content at version 1", () => {
		expect(sharedPlugin().shared.contentVersion).toBe(1);
	});

	it("has no upgrade steps, as it has only one content version", () => {
		const upgrades = sharedPlugin().shared.upgrades ?? {};

		expect(Object.keys(upgrades)).toEqual([]);
	});
});

describe("the short answer plugin's server entry", () => {
	it("carries the same manifest, type and shared part as the shared entry", async () => {
		const server = await serverPlugin();

		expect(server.manifest).toEqual(sharedPlugin().manifest);
		expect(server.type).toBe(ID);
		expect(server.shared.contentVersion).toBe(1);
	});

	it("installs in a registry on its own", async () => {
		const registry = createQuestionRegistry([await serverPlugin()]);

		expect(registry.plugins.map((plugin) => plugin.type)).toEqual([ID]);
	});

	it("is not a checked type, as it has no checker part", async () => {
		const server = await serverPlugin();
		const registry = createQuestionRegistry([server]);

		expect(server.checked).toBeUndefined();
		expect(registry.isChecked(ID)).toBe(false);
	});
});
