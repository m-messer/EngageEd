import { describe, expect, it } from "vitest";
import { PluginRegistryError } from "@engageed/plugin-sdk";
import { createServerRegistry } from "@engageed/plugin-sdk/server";
import { SHORT_CHECKED_TYPE, shortCheckedPlugin } from "@engageed/plugin-sdk/testing";
import { PLUGINS } from "@engageed/plugins";
import { createApiCheckerFacade, createApiPreviewCheckerFacade } from "../../src/checkers";
import { loadConfig } from "../../src/config";

// F15, slice servers (ADR-016): a plugin installed while the app runs is not
// one of those the configuration was read for, so its facade is made from the
// variables that were set at boot.
describe("the checker settings of a plugin installed later", () => {
	const registry = createServerRegistry([...PLUGINS, shortCheckedPlugin]);

	it.each([
		["authoring", createApiCheckerFacade],
		["preview", createApiPreviewCheckerFacade],
	])("are its own CHECKER_* variables, in the %s facade", (_name, createFacade) => {
		expect(createFacade(loadConfig({ CHECKER_SHORT_URL: "http://checker-short:9000" }), undefined, registry).has(SHORT_CHECKED_TYPE)).toBe(true);
		const attempt = () => createFacade(loadConfig({ CHECKER_SHORT_URL: "nonsense" }), undefined, registry);
		expect(attempt).toThrow(PluginRegistryError);
		expect(attempt).toThrow("CHECKER_SHORT_URL");
		expect(attempt).not.toThrow("nonsense");
	});

	it("are its defaults when none is set, and never another plugin's", () => {
		const config = loadConfig({ CHECKER_SHORTER_URL: "nonsense" });

		expect(createApiCheckerFacade(config, undefined, registry).has(SHORT_CHECKED_TYPE)).toBe(true);
	});
});
