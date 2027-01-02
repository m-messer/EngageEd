import { createQuestionRegistry, PLUGIN_API_VERSION, pluginManifestSchema } from "@engageed/plugin-sdk";
import { createServerRegistry } from "@engageed/plugin-sdk/server";
import { describe, expect, it } from "vitest";
import { audienceQuestionsOf, QA_TYPE, serverPlugin, sharedPlugin } from "../support/plugin.js";

/*
 * F18 "Q&A", api-slot slice: the Q&A slot is a bundled plugin, its own
 * workspace, @engageed/plugin-qa in plugins/qa. Its id is its question type
 * (ADR-015), its content is at version 1, and its shared part sets
 * audienceQuestions, which plugin contract 1.1.0 added, so a question of its
 * type collects audience questions instead of answers. It has a server part
 * and no checker.
 */

describe("the Q&A plugin's manifest", () => {
	it("has its reverse domain name id and is named Q&A", async () => {
		const { manifest } = await sharedPlugin();

		expect(manifest.id).toBe(QA_TYPE);
		expect(manifest.name).toBe("Q&A");
	});

	it("parses with the manifest schema", async () => {
		expect(pluginManifestSchema.safeParse((await sharedPlugin()).manifest).success).toBe(true);
	});

	it("requires plugin contract ^1.1.0, the first with audienceQuestions, which this core implements", async () => {
		const { manifest } = await sharedPlugin();

		expect(manifest.requires).toBe("^1.1.0");
		// 1.2.0 (F19) is a later minor version, so it still satisfies ^1.1.0.
		expect(PLUGIN_API_VERSION).toBe("1.2.0");
	});

	it("is AGPL-3.0-or-later and stable, names its publisher and has a semantic version", async () => {
		const { manifest } = await sharedPlugin();

		expect(manifest.licence).toBe("AGPL-3.0-or-later");
		expect(manifest.maturity).toBe("stable");
		expect(manifest.publisher.trim()).not.toBe("");
		expect(manifest.version.split(".")).toHaveLength(3);
	});
});

describe("the Q&A plugin's type, content version and flag", () => {
	it("has its id as its type", async () => {
		expect((await sharedPlugin()).type).toBe(QA_TYPE);
	});

	it("stores content at version 1, with no upgrade steps", async () => {
		const { shared } = await sharedPlugin();

		expect(shared.contentVersion).toBe(1);
		expect(Object.keys(shared.upgrades ?? {})).toEqual([]);
	});

	it("collects audience questions: its shared part sets audienceQuestions to true", async () => {
		expect(audienceQuestionsOf(await sharedPlugin())).toBe(true);
	});
});

describe("the Q&A plugin's server entry", () => {
	it("carries the same manifest, type and shared part as the shared entry, the flag included", async () => {
		const server = await serverPlugin();
		const shared = await sharedPlugin();

		expect(server.manifest).toEqual(shared.manifest);
		expect(server.type).toBe(QA_TYPE);
		expect(server.shared.contentVersion).toBe(1);
		expect(audienceQuestionsOf(server)).toBe(true);
	});

	it("installs in a server registry on its own, keeping the flag on the plugin found by its type", async () => {
		const registry = createServerRegistry([await serverPlugin()]);

		expect(registry.plugins.map((plugin) => plugin.type)).toEqual([QA_TYPE]);
		const found = registry.plugin(QA_TYPE);
		expect(found).toBeDefined();
		expect(found && audienceQuestionsOf(found)).toBe(true);
	});

	it("is not a checked type, as it has no checker part", async () => {
		const server = await serverPlugin();
		const registry = createQuestionRegistry([server]);

		expect(server.checked).toBeUndefined();
		expect(registry.isChecked(QA_TYPE)).toBe(false);
	});
});
