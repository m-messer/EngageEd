import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { CheckerFacade } from "@engageed/checkers";
import { PluginRegistryError, type QuestionRegistry } from "@engageed/plugin-sdk";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import {
	SHORT_CHECKED_TYPE,
	SHORT_TYPE,
	shortCheckedPlugin,
	shortPlugin,
	shortRequiringNextApi,
	shortWithBadId,
	shortWithUpgradeGap,
} from "@engageed/plugin-sdk/testing";
import { mcqServerPlugin, PLUGINS } from "@engageed/plugins";
import { type Config, loadConfig } from "../../src/config";

// F14 "freeze plugin contract v1", worker slice, criterion W3 (ADR-015),
// without any service.
//
// The boot seam: src/plugins.ts exports `buildWorkerQuestionTypes(plugins,
// config, log?)`, as the API's src/plugins.ts exports `buildQuestionTypes`.
// src/index.ts calls it with `PLUGINS` and its configuration before it opens
// any connection. It builds the registry with `createQuestionRegistry` and
// the checker facade with `checkersFor` (purpose "check") from the registry
// and `config.checkerConfigByType`, under `config.checkerTimeoutMs`, and
// returns them as `registry` and `checkers`. It is pure: a malformed plugin
// throws the registry's `PluginRegistryError`, naming it. The module is
// loaded dynamically, so that before it exists each test fails by naming
// what is missing.
//
// `loadConfig(env, plugins = PLUGINS)` builds the registry first, so a
// malformed plugin stops the process there, and returns `checkerConfigByType`
// from the installed plugins' CHECKER_<envName>_* variables.

const PLUGINS_PATH = "../../src/plugins";

type WorkerQuestionTypes = {
	registry: QuestionRegistry<ServerQuestionPlugin>;
	checkers: CheckerFacade;
};

type BuildWorkerQuestionTypes = (
	plugins: readonly ServerQuestionPlugin[],
	config: Config,
	log?: (message: string) => void,
) => WorkerQuestionTypes;

async function loadBuild(): Promise<BuildWorkerQuestionTypes> {
	let module: Record<string, unknown>;
	try {
		module = (await import(/* @vite-ignore */ PLUGINS_PATH)) as Record<string, unknown>;
	} catch (error) {
		throw new Error(`src/plugins.ts did not load: ${String(error)}`);
	}
	if (typeof module.buildWorkerQuestionTypes !== "function") {
		throw new Error("src/plugins.ts does not export a function buildWorkerQuestionTypes");
	}
	return module.buildWorkerQuestionTypes as BuildWorkerQuestionTypes;
}

/** The configuration with each checked plugin's variables as given, as loadConfig would hand them over. */
function withCheckerConfig(config: Config, checkerConfigByType: Record<string, Record<string, string>>): Config {
	return { ...config, checkerConfigByType } as Config;
}

/** What the call threw, or a failure when it threw nothing. */
function thrownBy(call: () => unknown): unknown {
	try {
		call();
	} catch (error) {
		return error;
	}
	throw new Error("expected the call to throw");
}

describe("buildWorkerQuestionTypes", () => {
	it("builds the registry from PLUGINS in their order", async () => {
		const build = await loadBuild();

		const { registry } = build(PLUGINS, loadConfig({}), () => undefined);

		expect(registry.plugins.map((plugin) => plugin.type)).toEqual(PLUGINS.map((plugin) => plugin.type));
		expect(registry.plugin("io.github.m-messer.engageed.mcq")).toBe(mcqServerPlugin);
	});

	it("builds the facade from the checked plugins only", async () => {
		const build = await loadBuild();

		const { checkers } = build(PLUGINS, loadConfig({}), () => undefined);

		expect(checkers.has("io.github.m-messer.engageed.maths-expression")).toBe(true);
		expect(checkers.has("io.github.m-messer.engageed.stack")).toBe(true);
		expect(checkers.has("io.github.m-messer.engageed.mcq")).toBe(false);
	});

	it("installs a plugin core has never heard of, with a checker only when it has a checker part", async () => {
		const build = await loadBuild();

		const { registry, checkers } = build(
			[mcqServerPlugin, shortPlugin, shortCheckedPlugin],
			withCheckerConfig(loadConfig({}), { [SHORT_CHECKED_TYPE]: { URL: "http://checker-short:9000" } }),
			() => undefined,
		);

		expect(registry.plugins.map((plugin) => plugin.type)).toEqual(["io.github.m-messer.engageed.mcq", SHORT_TYPE, SHORT_CHECKED_TYPE]);
		expect(checkers.has(SHORT_TYPE)).toBe(false);
		expect(checkers.has(SHORT_CHECKED_TYPE)).toBe(true);
		expect(checkers.has("io.github.m-messer.engageed.maths-expression")).toBe(false);
	});

	it("refuses a checked plugin whose options refuse its variables, naming the plugin and the variable but not the value", async () => {
		const build = await loadBuild();

		const error = thrownBy(() =>
			build(
				[mcqServerPlugin, shortCheckedPlugin],
				withCheckerConfig(loadConfig({}), { [SHORT_CHECKED_TYPE]: { URL: "not a url" } }),
				() => undefined,
			),
		);

		expect(error).toBeInstanceOf(PluginRegistryError);
		expect((error as PluginRegistryError).pluginId).toBe(SHORT_CHECKED_TYPE);
		expect(String((error as Error).message)).toContain("CHECKER_SHORT_URL");
		expect(String((error as Error).message)).not.toContain("not a url");
	});

	describe("a malformed plugin stops boot, naming it", () => {
		it.each([
			["needs a later plugin API", shortRequiringNextApi],
			["has a gap in its upgrade steps", shortWithUpgradeGap],
		])("refuses a plugin that %s with PluginRegistryError naming its id", async (_reason, malformed) => {
			const build = await loadBuild();

			const error = thrownBy(() => build([mcqServerPlugin, malformed], loadConfig({}), () => undefined));

			expect(error).toBeInstanceOf(PluginRegistryError);
			expect((error as PluginRegistryError).pluginId).toBe(SHORT_TYPE);
		});

		it("refuses a plugin whose manifest has no id to name it by, naming its place in the list", async () => {
			const build = await loadBuild();

			const error = thrownBy(() => build([mcqServerPlugin, shortWithBadId], loadConfig({}), () => undefined));

			expect(error).toBeInstanceOf(PluginRegistryError);
			expect((error as Error).message).toContain("position 2");
		});

		it("refuses two plugins of one type", async () => {
			const build = await loadBuild();

			const error = thrownBy(() => build([shortPlugin, shortPlugin], loadConfig({}), () => undefined));

			expect(error).toBeInstanceOf(PluginRegistryError);
		});
	});
});

describe("loadConfig with plugins (W3)", () => {
	it("hands each checked plugin its own CHECKER_<envName>_* variables, keyed by what follows the prefix", () => {
		const config = loadConfig(
			{ CHECKER_SHORT_URL: "http://checker-short:9000", CHECKER_SHORT_POOL: "big", CHECKER_STACK_URL: "http://checker-stack:80" },
			[mcqServerPlugin, shortCheckedPlugin],
		);

		expect((config as unknown as { checkerConfigByType: unknown }).checkerConfigByType).toEqual({
			[SHORT_CHECKED_TYPE]: { URL: "http://checker-short:9000", POOL: "big" },
		});
	});

	it("reads only installed plugins' variables, so an uninstalled checker's bad value is no one's problem", () => {
		expect(() => loadConfig({ CHECKER_STACK_URL: "not a url" }, [mcqServerPlugin])).not.toThrow();
	});

	it("names a plugin's variable its options refuse, without repeating the value", () => {
		const attempt = () => loadConfig({ CHECKER_SHORT_URL: "hunter2 is not a url" }, [mcqServerPlugin, shortCheckedPlugin]);

		expect(attempt).toThrow("Invalid environment variables: CHECKER_SHORT_URL");
		expect(attempt).not.toThrow(/hunter2/);
	});

	it("leaves CHECKER_TIMEOUT_MS to core: it is no plugin's", () => {
		const config = loadConfig({ CHECKER_TIMEOUT_MS: "2500" }, [mcqServerPlugin, shortCheckedPlugin]);

		expect(config.checkerTimeoutMs).toBe(2500);
		expect((config as unknown as { checkerConfigByType: Record<string, unknown> }).checkerConfigByType[SHORT_CHECKED_TYPE]).toEqual({});
	});

	it("builds the registry first, so a malformed plugin stops the process with its name", () => {
		const error = thrownBy(() => loadConfig({}, [mcqServerPlugin, shortRequiringNextApi]));

		expect(error).toBeInstanceOf(PluginRegistryError);
		expect((error as PluginRegistryError).pluginId).toBe(SHORT_TYPE);
	});
});

/** Every TypeScript file under `directory`, as paths relative to `root`. */
function typeScriptFiles(directory: string, root: string): string[] {
	return readdirSync(directory).flatMap((name) => {
		const path = join(directory, name);
		if (statSync(path).isDirectory()) {
			return typeScriptFiles(path, root);
		}
		return path.endsWith(".ts") ? [relative(root, path)] : [];
	});
}

/** Each import in `source`: where from, and the names it brings in. */
function importsOf(source: string): { from: string; names: string[] }[] {
	const imports: { from: string; names: string[] }[] = [];
	for (const match of source.matchAll(/import\s+(?:type\s+)?(?:([\w$]+)\s*,?\s*)?(?:\{([^}]*)\})?\s*(?:from\s+)?"([^"]+)"/g)) {
		const names = (match[2] ?? "")
			.split(",")
			.map((name) => name.replace(/^\s*type\s+/, "").split(/\s+as\s+/)[0].trim())
			.filter((name) => name !== "");
		if (match[1] !== undefined) {
			names.push(match[1]);
		}
		imports.push({ from: match[3], names });
	}
	return imports;
}

describe("the worker's source (W3)", () => {
	const sourceRoot = resolve(__dirname, "../../src");
	const files = typeScriptFiles(sourceRoot, sourceRoot);
	// The discriminated unions and what dispatches over them in @engageed/shared.
	const unionNames = new Set([
		"questionSchema",
		"questionInputSchema",
		"studentQuestionSchema",
		"answerSchema",
		"questionResultsSchema",
		"questionFeedbackSchema",
		"summariseResponses",
		"feedbackFor",
		"QUESTION_TYPES",
	]);
	// The first-party adapters, which the plugins build from their own configuration.
	const adapterNames = new Set(["createMathsExpressionChecker", "createStackChecker", "MATHS_EXPRESSION_TRANSPORTS"]);

	it("scans the processors", () => {
		expect(files).toContain("evaluate.ts");
		expect(files).toContain("results.ts");
		expect(files).toContain("config.ts");
	});

	it("has no checked-types.ts: the registry says which types have a checker", () => {
		expect(existsSync(join(sourceRoot, "checked-types.ts"))).toBe(false);
	});

	it.each(files)("%s imports no checked-types module", (path) => {
		const imports = importsOf(readFileSync(join(sourceRoot, path), "utf8"));

		expect(imports.filter(({ from }) => from.includes("checked-types")).map(({ from }) => from)).toEqual([]);
	});

	it.each(files)("%s imports no question union from @engageed/shared and no checker adapter", (path) => {
		const imports = importsOf(readFileSync(join(sourceRoot, path), "utf8"));

		const unions = imports.filter(({ from }) => from === "@engageed/shared").flatMap(({ names }) => names.filter((name) => unionNames.has(name)));
		const adapters = imports
			.filter(({ from }) => from === "@engageed/checkers")
			.flatMap(({ names }) => names.filter((name) => adapterNames.has(name)));
		expect(unions).toEqual([]);
		expect(adapters).toEqual([]);
	});
});

describe("src/index.ts (W3)", () => {
	const source = readFileSync(resolve(__dirname, "../../src/index.ts"), "utf8");

	it("builds the question types from PLUGINS", () => {
		expect(source).toMatch(/\bbuildWorkerQuestionTypes\(\s*PLUGINS\b/);
	});

	it("builds them before it opens any connection", () => {
		const built = source.search(/\bbuildWorkerQuestionTypes\(/);
		expect(built).toBeGreaterThanOrEqual(0);
		for (const connection of [/\bnew Redis\(/, /\bcreateWorkerPool\(/]) {
			const opened = source.search(connection);
			expect(opened, String(connection)).toBeGreaterThan(built);
		}
	});
});
