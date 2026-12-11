import { describe, expect, it } from "vitest";
import { PluginRegistryError, type QuestionPlugin } from "../../src/index.js";
import { checkPlugins } from "../../src/registry-checks.js";
import { SHORT_TYPE, shortPlugin } from "../../src/testing.js";

/** Runs the boot checks on plugins that must be refused and gives the error they were refused with. */
function refusal(plugins: readonly QuestionPlugin[]): PluginRegistryError {
	let thrown: unknown;
	try {
		checkPlugins(plugins);
	} catch (error) {
		thrown = error;
	}
	expect(thrown).toBeInstanceOf(PluginRegistryError);
	return thrown as PluginRegistryError;
}

describe("checkPlugins", () => {
	it("accepts the valid fixture", () => {
		expect(() => checkPlugins([shortPlugin])).not.toThrow();
	});

	it("refuses a plugin with no shared part as a registry error naming it, not a type error", () => {
		const withoutShared = { ...shortPlugin, shared: undefined } as unknown as QuestionPlugin;

		const error = refusal([withoutShared]);

		expect(error.pluginId).toBe(SHORT_TYPE);
		expect(error.message).toContain(SHORT_TYPE);
	});

	it("refuses a list entry that is not an object, saying which list position failed", () => {
		const error = refusal([shortPlugin, null as unknown as QuestionPlugin]);

		expect(error.message).toMatch(/\bposition 2\b/);
		expect(error.pluginId).toBeUndefined();
	});
});
