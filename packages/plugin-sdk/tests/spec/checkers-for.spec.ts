import { describe, expect, it } from "vitest";
import { type Checker, CheckerUnavailableError, createCheckerFacade } from "@engageed/checkers";
import { createFakeChecker } from "@engageed/checkers/testing";
import { createQuestionRegistry, PluginRegistryError, type QuestionRegistry } from "../../src/index.js";
import * as server from "../../src/server.js";
import type { CheckerPurpose, ServerQuestionPlugin } from "../../src/server.js";
import { SHORT_CHECKED_TYPE, SHORT_TYPE, shortCheckedPlugin, shortPlugin } from "../../src/testing.js";

/*
 * F14, slice checker-contract (ADR-015, K3): `checkersFor` from
 * `@engageed/plugin-sdk/server` takes the registry, the configuration by
 * type and the purpose, and builds the adapters a `CheckerFacade` is made
 * from, one per checked plugin, keyed by its type. The configuration holds,
 * for each type, the `<KEY>`s of its `CHECKER_<envName>_<KEY>` variables and
 * their values, which core reads once in its config; the plugin's `options`
 * parse them.
 *
 * The function is looked up at run time rather than imported by name, so
 * that before it exists each test fails on what it checks instead of the
 * whole file failing to load.
 */

type ConfigByType = Record<string, Record<string, string>>;
type CheckersFor = (
	registry: QuestionRegistry<ServerQuestionPlugin>,
	configByType: ConfigByType,
	purpose: CheckerPurpose,
) => Record<string, Checker<unknown>>;

/** `checkersFor` from the server entry, or a failure that names it while there is none. */
function checkersFor(...args: Parameters<CheckersFor>): ReturnType<CheckersFor> {
	const found = (server as unknown as Record<string, unknown>).checkersFor;
	if (typeof found !== "function") {
		throw new Error("@engageed/plugin-sdk/server exports no checkersFor yet");
	}
	return (found as CheckersFor)(...args);
}

type ShortOptions = { URL: string };

/** The checked short answer plugin, recording each adapter it makes: the options and purpose it was given, and the adapter. */
function recordingCheckedPlugin() {
	const made: { options: ShortOptions; purpose: CheckerPurpose; checker: Checker<Record<never, never>> }[] = [];
	const checked = shortCheckedPlugin.checked;
	if (checked === undefined) {
		throw new Error("the checked short answer fixture has no checker part");
	}
	const plugin: typeof shortCheckedPlugin = {
		...shortCheckedPlugin,
		checked: {
			...checked,
			createChecker(options, purpose) {
				const checker = createFakeChecker<Record<never, never>>({
					mode: "answer",
					results: { "forty two": { correct: true } },
				});
				made.push({ options, purpose, checker });
				return checker;
			},
		},
	};
	return { plugin, made };
}

/** Throws what `run` throws, or fails the test when it throws nothing. */
function thrownBy(run: () => unknown): unknown {
	try {
		run();
	} catch (error) {
		return error;
	}
	expect.fail("expected it to throw");
}

describe("checkersFor (K3)", () => {
	it("builds one adapter per checked plugin, keyed by its type, from the plugin's parsed options", () => {
		const { plugin, made } = recordingCheckedPlugin();
		const registry = createQuestionRegistry<ServerQuestionPlugin>([plugin]);

		const checkers = checkersFor(registry, { [SHORT_CHECKED_TYPE]: { URL: "http://checker-short.internal:9000" } }, "check");

		expect(Object.keys(checkers)).toEqual([SHORT_CHECKED_TYPE]);
		expect(made).toHaveLength(1);
		expect(made[0].options).toEqual({ URL: "http://checker-short.internal:9000" });
		expect(checkers[SHORT_CHECKED_TYPE]).toBe(made[0].checker);
	});

	it.each(["check", "preview"] as const)("passes the purpose %s through to the plugin", (purpose) => {
		const { plugin, made } = recordingCheckedPlugin();
		const registry = createQuestionRegistry<ServerQuestionPlugin>([plugin]);

		checkersFor(registry, { [SHORT_CHECKED_TYPE]: { URL: "http://checker-short:8080" } }, purpose);

		expect(made.map((each) => each.purpose)).toEqual([purpose]);
	});

	it("fills the plugin's defaults when no variable of its was set", () => {
		const { plugin, made } = recordingCheckedPlugin();
		const registry = createQuestionRegistry<ServerQuestionPlugin>([plugin]);

		checkersFor(registry, {}, "check");

		expect(made.map((each) => each.options)).toEqual([{ URL: "http://checker-short:8080" }]);
	});

	it("ignores the plugins without a checker part, and their configuration", () => {
		const { plugin, made } = recordingCheckedPlugin();
		const registry = createQuestionRegistry<ServerQuestionPlugin>([shortPlugin, plugin]);

		const checkers = checkersFor(registry, { [SHORT_TYPE]: { URL: "not a url" } }, "check");

		expect(Object.keys(checkers)).toEqual([SHORT_CHECKED_TYPE]);
		expect(made).toHaveLength(1);
	});

	it("builds nothing from a registry with no checked plugin", () => {
		const registry = createQuestionRegistry<ServerQuestionPlugin>([shortPlugin]);

		expect(checkersFor(registry, {}, "check")).toEqual({});
	});

	it("builds the adapters with the fixture's own createChecker too", () => {
		const registry = createQuestionRegistry<ServerQuestionPlugin>([shortPlugin, shortCheckedPlugin]);

		const checkers = checkersFor(registry, {}, "preview");

		expect(Object.keys(checkers)).toEqual([SHORT_CHECKED_TYPE]);
		expect(checkers[SHORT_CHECKED_TYPE]?.check).toBeTypeOf("function");
	});

	it("gives a facade that reaches the plugin's adapter by its type, and no other", async () => {
		const { plugin } = recordingCheckedPlugin();
		const registry = createQuestionRegistry<ServerQuestionPlugin>([shortPlugin, plugin]);
		const checkers = checkersFor(registry, {}, "check");
		// Cast, as the facade's options still name the closed list of types until K2 lands.
		const facade = createCheckerFacade({ checkers, timeoutMs: 1000 } as unknown as Parameters<typeof createCheckerFacade>[0]);
		const open = facade as unknown as {
			check(type: string, request: { references: string[]; response: string; settings: unknown }): Promise<unknown>;
			has(type: string): boolean;
		};

		expect(open.has(SHORT_CHECKED_TYPE)).toBe(true);
		expect(open.has(SHORT_TYPE)).toBe(false);
		await expect(open.check(SHORT_CHECKED_TYPE, { references: ["42"], response: "forty two", settings: {} })).resolves.toEqual({
			correct: true,
		});
		await expect(open.check(SHORT_TYPE, { references: ["42"], response: "forty two", settings: {} })).rejects.toBeInstanceOf(
			CheckerUnavailableError,
		);
	});

	describe("when a plugin's options refuse its configuration", () => {
		const refused = { [SHORT_CHECKED_TYPE]: { URL: "hunter2 is not a url" } };

		it("throws PluginRegistryError naming the plugin and the variable", () => {
			const registry = createQuestionRegistry<ServerQuestionPlugin>([shortPlugin, shortCheckedPlugin]);

			const error = thrownBy(() => checkersFor(registry, refused, "check"));

			expect(error).toBeInstanceOf(PluginRegistryError);
			expect((error as PluginRegistryError).pluginId).toBe(SHORT_CHECKED_TYPE);
			expect((error as Error).message).toContain(SHORT_CHECKED_TYPE);
			expect((error as Error).message).toContain("CHECKER_SHORT_URL");
		});

		it("does not repeat the refused value, which may be a secret", () => {
			const registry = createQuestionRegistry<ServerQuestionPlugin>([shortCheckedPlugin]);

			const error = thrownBy(() => checkersFor(registry, refused, "check"));

			expect(error).toBeInstanceOf(PluginRegistryError);
			expect((error as Error).message).not.toContain("hunter2");
		});

		it("makes no adapter for it", () => {
			const { plugin, made } = recordingCheckedPlugin();
			const registry = createQuestionRegistry<ServerQuestionPlugin>([plugin]);

			expect(thrownBy(() => checkersFor(registry, refused, "preview"))).toBeInstanceOf(PluginRegistryError);
			expect(made).toEqual([]);
		});
	});
});
