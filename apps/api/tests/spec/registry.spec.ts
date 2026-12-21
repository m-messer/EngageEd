import { describe, expect, it } from "vitest";
import { PluginRegistryError } from "@engageed/plugin-sdk";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import { SHORT_TYPE, shortPlugin } from "@engageed/plugin-sdk/testing";
import { mcqServerPlugin, PLUGINS } from "@engageed/plugins";
import { loadConfig } from "../../src/config";
import { buildQuestionTypes } from "../../src/plugins";
import { createServerRegistry } from "../../src/registry";

/**
 * The short answer plugin without its server part, as a plugin built for the
 * web app alone would be installed. The shared registry cannot tell it is on
 * the server, so it passes `createQuestionRegistry`; the API must not.
 */
const shortWithoutServer = Object.fromEntries(
	Object.entries(shortPlugin).filter(([key]) => key !== "server"),
) as unknown as ServerQuestionPlugin;

/** What the call threw, or a failure when it threw nothing. */
function thrownBy(call: () => unknown): unknown {
	try {
		call();
	} catch (error) {
		return error;
	}
	throw new Error("expected the call to throw");
}

/** The refusal names the plugin by its id, both in the message and as `pluginId`. */
function expectRefusalNaming(error: unknown, pluginId: string): void {
	expect(error).toBeInstanceOf(PluginRegistryError);
	expect((error as PluginRegistryError).pluginId).toBe(pluginId);
	expect((error as Error).message).toContain(pluginId);
	expect((error as Error).message).toContain("server part");
}

describe("createServerRegistry", () => {
	it("builds the registry of the bundled plugins, in their order", () => {
		const registry = createServerRegistry(PLUGINS);

		expect(registry.plugins.map((plugin) => plugin.type)).toEqual(PLUGINS.map((plugin) => plugin.type));
	});

	it("refuses a plugin with no server part, naming it", () => {
		expectRefusalNaming(
			thrownBy(() => createServerRegistry([mcqServerPlugin, shortWithoutServer])),
			SHORT_TYPE,
		);
	});

	it("refuses a plugin whose server part is not an object, naming it", () => {
		const shortWithServerNull = { ...shortPlugin, server: null } as unknown as ServerQuestionPlugin;

		expectRefusalNaming(thrownBy(() => createServerRegistry([shortWithServerNull])), SHORT_TYPE);
	});

	it("leaves the shared registry's own refusals to it", () => {
		const error = thrownBy(() => createServerRegistry([shortPlugin, shortPlugin]));

		expect(error).toBeInstanceOf(PluginRegistryError);
		expect((error as Error).message).toContain(SHORT_TYPE);
	});
});

describe("boot refuses a plugin with no server part", () => {
	it("in loadConfig, before any variable is read", () => {
		expectRefusalNaming(
			thrownBy(() => loadConfig({}, [mcqServerPlugin, shortWithoutServer])),
			SHORT_TYPE,
		);
	});

	it("in buildQuestionTypes, before any facade is built", () => {
		expectRefusalNaming(
			thrownBy(() => buildQuestionTypes([mcqServerPlugin, shortWithoutServer], loadConfig({}), () => undefined)),
			SHORT_TYPE,
		);
	});
});
