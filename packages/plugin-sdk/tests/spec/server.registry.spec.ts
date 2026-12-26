import { describe, expect, it } from "vitest";
import { PluginRegistryError } from "../../src/errors.js";
import { createServerRegistry, type ServerQuestionPlugin } from "../../src/server.js";
import { SHORT_CHECKED_TYPE, SHORT_TYPE, shortCheckedPlugin, shortPlugin } from "../../src/testing.js";

// The API and the worker both build their registry through
// `createServerRegistry`, so both refuse the same plugins at boot.

/**
 * The short answer plugin without its server part, as a plugin built for the
 * web app alone would be installed. The shared registry cannot tell it is on
 * the server, so it passes `createQuestionRegistry`; a server must not.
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
	it("builds the registry of server plugins, in their order", () => {
		const registry = createServerRegistry([shortCheckedPlugin, shortPlugin]);

		expect(registry.plugins.map((plugin) => plugin.type)).toEqual([SHORT_CHECKED_TYPE, SHORT_TYPE]);
	});

	it("refuses a plugin with no server part, naming it", () => {
		expectRefusalNaming(thrownBy(() => createServerRegistry([shortCheckedPlugin, shortWithoutServer])), SHORT_TYPE);
	});

	it("refuses a plugin whose server part is not an object, naming it", () => {
		const shortWithServerNull = { ...shortPlugin, server: null } as unknown as ServerQuestionPlugin;

		expectRefusalNaming(thrownBy(() => createServerRegistry([shortWithServerNull])), SHORT_TYPE);
	});

	it("refuses a server part the plugin only inherits, naming it", () => {
		const shortInheritingServer = Object.create(shortPlugin) as ServerQuestionPlugin;
		const { server: _inherited, ...ownParts } = shortPlugin;
		Object.assign(shortInheritingServer, ownParts);

		expectRefusalNaming(thrownBy(() => createServerRegistry([shortInheritingServer])), SHORT_TYPE);
	});

	it("leaves the shared registry's own refusals to it", () => {
		const error = thrownBy(() => createServerRegistry([shortPlugin, shortPlugin]));

		expect(error).toBeInstanceOf(PluginRegistryError);
		expect((error as Error).message).toContain(SHORT_TYPE);
	});
});
