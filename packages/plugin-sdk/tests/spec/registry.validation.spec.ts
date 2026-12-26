import { describe, expect, it } from "vitest";
import { createQuestionRegistry, PluginRegistryError, type QuestionPlugin } from "../../src/index.js";
import {
	SHORT_TYPE,
	shortCheckedPlugin,
	shortCheckedWithBadEnvName,
	shortClaimingFirstPartyType,
	shortManifest,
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

/** Builds a registry that must be refused and gives the error it was refused with. */
function refusal(plugins: readonly QuestionPlugin[]): PluginRegistryError {
	let thrown: unknown;
	try {
		createQuestionRegistry(plugins);
	} catch (error) {
		thrown = error;
	}
	expect(thrown).toBeInstanceOf(PluginRegistryError);
	return thrown as PluginRegistryError;
}

/** Checks that a refusal names the plugin by its id, in the message and in `pluginId`. */
function expectNamed(error: PluginRegistryError, pluginId: string): void {
	expect(error.message).toContain(pluginId);
	expect(error.pluginId).toBe(pluginId);
}

/** A first-party plugin built from the short answer fixture, which may keep the short type its id maps to. */
const firstPartyStack: QuestionPlugin = {
	...shortPlugin,
	manifest: { ...shortManifest, id: "io.github.m-messer.engageed.stack", name: "STACK" },
	type: "stack",
};

describe("createQuestionRegistry: a plugin it accepts (R2)", () => {
	it("accepts the valid fixtures and a first-party plugin with its first-party type", () => {
		expect(() => createQuestionRegistry([firstPartyStack, shortPlugin, shortCheckedPlugin])).not.toThrow();
	});

	it.each(["^1.0.0", "~1.0.0", ">=1.0.0 <2.0.0", "1.x", "*"])("accepts a plugin whose requires is %s", (requires) => {
		const plugin: QuestionPlugin = { ...shortPlugin, manifest: { ...shortManifest, requires } };

		expect(() => createQuestionRegistry([plugin])).not.toThrow();
	});

	it("accepts content version 1 with no upgrade steps", () => {
		const plugin: QuestionPlugin = { ...shortPlugin, shared: { ...shortPlugin.shared, contentVersion: 1, upgrades: undefined } };

		expect(() => createQuestionRegistry([plugin])).not.toThrow();
	});
});

describe("createQuestionRegistry: a malformed manifest (R2)", () => {
	it("refuses a manifest that names no publisher, naming the plugin", () => {
		expectNamed(refusal([shortWithoutPublisher]), SHORT_TYPE);
	});

	it("refuses a manifest whose version is not a semantic version, naming the plugin", () => {
		expectNamed(refusal([shortWithBadVersion]), SHORT_TYPE);
	});

	it("refuses a manifest with a bad id and, having no id to name, says which list position failed", () => {
		// The bad plugin is the third in the list: its zero-based index is 2 and its position 3.
		const error = refusal([shortPlugin, shortCheckedPlugin, shortWithBadId]);

		expect(error.message).toMatch(/\b[23]\b/);
	});

	it("refuses a plugin with no manifest at all, saying which list position failed", () => {
		const withoutManifest = { ...shortPlugin, manifest: undefined } as unknown as QuestionPlugin;

		const error = refusal([shortPlugin, shortCheckedPlugin, withoutManifest]);

		expect(error.message).toMatch(/\b[23]\b/);
		expect(error.pluginId).toBeUndefined();
	});
});

describe("createQuestionRegistry: the plugin contract version (R2)", () => {
	it("refuses a plugin whose requires excludes this core's PLUGIN_API_VERSION, naming it", () => {
		expectNamed(refusal([shortRequiringNextApi]), SHORT_TYPE);
	});

	it("refuses a plugin whose requires is not a valid range, naming it", () => {
		expectNamed(refusal([shortWithBadRequires]), SHORT_TYPE);
	});
});

describe("createQuestionRegistry: types (R2)", () => {
	it("refuses two plugins that share a type, naming the second", () => {
		expectNamed(refusal([shortPlugin, shortPlugin]), SHORT_TYPE);
	});

	it("refuses a first-party plugin installed twice", () => {
		expectNamed(refusal([firstPartyStack, shortPlugin, firstPartyStack]), "io.github.m-messer.engageed.stack");
	});

	it("refuses a third-party plugin that claims the first-party type mcq, naming it", () => {
		expectNamed(refusal([shortClaimingFirstPartyType]), SHORT_TYPE);
	});

	it("refuses a third-party plugin whose type is not its id, naming it", () => {
		expectNamed(refusal([shortWithAnotherType]), SHORT_TYPE);
	});

	it("refuses a first-party plugin whose type is another first-party type, naming it", () => {
		const stackClaimingMcq: QuestionPlugin = { ...firstPartyStack, type: "mcq" };

		expectNamed(refusal([stackClaimingMcq]), "io.github.m-messer.engageed.stack");
	});

	it("names the faulty plugin, not the valid ones before it", () => {
		const error = refusal([firstPartyStack, shortWithAnotherType]);

		expect(error.pluginId).toBe(SHORT_TYPE);
	});
});

describe("createQuestionRegistry: content versions (R2)", () => {
	it("refuses a content version below 1, naming the plugin", () => {
		expectNamed(refusal([shortWithZeroContentVersion]), SHORT_TYPE);
	});

	it("refuses a negative content version, naming the plugin", () => {
		const negative: QuestionPlugin = { ...shortPlugin, shared: { ...shortPlugin.shared, contentVersion: -1 } };

		expectNamed(refusal([negative]), SHORT_TYPE);
	});

	it("refuses a content version that is not a whole number, naming the plugin", () => {
		expectNamed(refusal([shortWithFractionalContentVersion]), SHORT_TYPE);
	});

	it("refuses a content version that is not a finite number, naming the plugin", () => {
		const notANumber: QuestionPlugin = { ...shortPlugin, shared: { ...shortPlugin.shared, contentVersion: Number.NaN } };
		const infinite: QuestionPlugin = { ...shortPlugin, shared: { ...shortPlugin.shared, contentVersion: Number.POSITIVE_INFINITY } };

		expectNamed(refusal([notANumber]), SHORT_TYPE);
		expectNamed(refusal([infinite]), SHORT_TYPE);
	});

	it("refuses a missing upgrade step below the content version, naming the plugin", () => {
		expectNamed(refusal([shortWithUpgradeGap]), SHORT_TYPE);
	});

	it("refuses a content version above 1 with no upgrade steps, naming the plugin", () => {
		expectNamed(refusal([shortWithoutUpgrades]), SHORT_TYPE);
	});

	it("refuses an upgrade step that is not a function, naming the plugin", () => {
		const notAFunction = {
			...shortPlugin,
			shared: { ...shortPlugin.shared, upgrades: { 1: "upgrade" } },
		} as unknown as QuestionPlugin;

		expectNamed(refusal([notAFunction]), SHORT_TYPE);
	});
});

describe("createQuestionRegistry: the checker part (R2)", () => {
	it("refuses a checker part whose envName is not upper snake case, naming the plugin", () => {
		expectNamed(refusal([shortCheckedWithBadEnvName]), shortCheckedWithBadEnvName.manifest.id);
	});

	it.each(["", "SHORT-CHECKER", "1SHORT", "SHORT__CHECKER", "_SHORT", "SHORT_", "Short"])(
		"refuses the envName %j",
		(envName) => {
			const plugin = { ...shortCheckedPlugin, checked: { ...shortCheckedPlugin.checked, envName } } as QuestionPlugin;

			expectNamed(refusal([plugin]), shortCheckedPlugin.manifest.id);
		},
	);

	it.each(["SHORT", "MATHS_EXPRESSION", "STACK2"])("accepts the envName %j", (envName) => {
		const plugin = { ...shortCheckedPlugin, checked: { ...shortCheckedPlugin.checked, envName } } as QuestionPlugin;

		expect(() => createQuestionRegistry([plugin])).not.toThrow();
	});
});
