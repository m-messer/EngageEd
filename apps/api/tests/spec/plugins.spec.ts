import { readdirSync, readFileSync, statSync } from "node:fs";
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
import * as shared from "@engageed/shared";
import { type Config, loadConfig } from "../../src/config";

// F14 "freeze plugin contract v1", API slice (ADR-015): criteria A1, A2 and
// the first sentence of A3, without any service.
//
// The boot seam: src/plugins.ts exports `buildQuestionTypes(plugins, config,
// log?)`, which src/index.ts calls with `PLUGINS` and its configuration
// before it opens any connection. It builds the registry with
// `createQuestionRegistry`, then the authoring facade and the preview facade
// with `checkersFor` from the registry and `config.checkerConfigByType`
// (purposes "check" and "preview"), under `config.checkerTimeoutMs`, and
// returns them as `registry`, `checkers` and `previewCheckers`. It is pure: a
// malformed plugin throws the registry's `PluginRegistryError`, naming it,
// before anything is connected. The module is loaded dynamically, so that
// before it exists each test fails by naming what is missing.

const PLUGINS_PATH = "../../src/plugins";

type QuestionTypes = {
	registry: QuestionRegistry<ServerQuestionPlugin>;
	checkers: CheckerFacade;
	previewCheckers: CheckerFacade;
};

type BuildQuestionTypes = (
	plugins: readonly ServerQuestionPlugin[],
	config: Config,
	log?: (message: string) => void,
) => QuestionTypes;

async function loadBuildQuestionTypes(): Promise<BuildQuestionTypes> {
	let module: Record<string, unknown>;
	try {
		module = (await import(/* @vite-ignore */ PLUGINS_PATH)) as Record<string, unknown>;
	} catch (error) {
		throw new Error(`src/plugins.ts did not load: ${String(error)}`);
	}
	if (typeof module.buildQuestionTypes !== "function") {
		throw new Error("src/plugins.ts does not export a function buildQuestionTypes");
	}
	return module.buildQuestionTypes as BuildQuestionTypes;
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

describe("buildQuestionTypes", () => {
	it("builds the registry from PLUGINS in their order", async () => {
		const buildQuestionTypes = await loadBuildQuestionTypes();

		const { registry } = buildQuestionTypes(PLUGINS, loadConfig({}), () => undefined);

		expect(registry.plugins.map((plugin) => plugin.type)).toEqual(PLUGINS.map((plugin) => plugin.type));
		expect(registry.plugin("io.github.m-messer.engageed.mcq")).toBe(mcqServerPlugin);
	});

	it("builds both facades from the checked plugins only", async () => {
		const buildQuestionTypes = await loadBuildQuestionTypes();

		const { checkers, previewCheckers } = buildQuestionTypes(PLUGINS, loadConfig({}), () => undefined);

		for (const facade of [checkers, previewCheckers]) {
			expect(facade.has("io.github.m-messer.engageed.maths-expression")).toBe(true);
			expect(facade.has("io.github.m-messer.engageed.stack")).toBe(true);
			expect(facade.has("io.github.m-messer.engageed.mcq")).toBe(false);
		}
	});

	it("installs a plugin core has never heard of, and a checker for it only when it has a checker part", async () => {
		const buildQuestionTypes = await loadBuildQuestionTypes();

		const { registry, checkers, previewCheckers } = buildQuestionTypes(
			[mcqServerPlugin, shortPlugin, shortCheckedPlugin],
			withCheckerConfig(loadConfig({}), { [SHORT_CHECKED_TYPE]: { URL: "http://checker-short:9000" } }),
			() => undefined,
		);

		expect(registry.plugins.map((plugin) => plugin.type)).toEqual(["io.github.m-messer.engageed.mcq", SHORT_TYPE, SHORT_CHECKED_TYPE]);
		for (const facade of [checkers, previewCheckers]) {
			expect(facade.has(SHORT_TYPE)).toBe(false);
			expect(facade.has(SHORT_CHECKED_TYPE)).toBe(true);
			expect(facade.has("io.github.m-messer.engageed.maths-expression")).toBe(false);
		}
	});

	it("refuses a checked plugin whose options refuse its variables, naming the plugin and the variable", async () => {
		const buildQuestionTypes = await loadBuildQuestionTypes();

		const error = thrownBy(() =>
			buildQuestionTypes(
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

	describe("A2: a malformed plugin stops boot, naming it", () => {
		it.each([
			["needs a later plugin API", shortRequiringNextApi],
			["has a gap in its upgrade steps", shortWithUpgradeGap],
		])("refuses a plugin that %s with PluginRegistryError naming its id", async (_reason, malformed) => {
			const buildQuestionTypes = await loadBuildQuestionTypes();

			const error = thrownBy(() => buildQuestionTypes([mcqServerPlugin, malformed], loadConfig({}), () => undefined));

			expect(error).toBeInstanceOf(PluginRegistryError);
			expect((error as PluginRegistryError).pluginId).toBe(SHORT_TYPE);
			expect((error as Error).message).toContain(SHORT_TYPE);
		});

		it("refuses a plugin whose manifest has no id to name it by, naming its place in the list", async () => {
			const buildQuestionTypes = await loadBuildQuestionTypes();

			const error = thrownBy(() => buildQuestionTypes([mcqServerPlugin, shortWithBadId], loadConfig({}), () => undefined));

			expect(error).toBeInstanceOf(PluginRegistryError);
			expect((error as Error).message).toContain("position 2");
		});

		it("refuses two plugins of one type", async () => {
			const buildQuestionTypes = await loadBuildQuestionTypes();

			const error = thrownBy(() => buildQuestionTypes([shortPlugin, shortPlugin], loadConfig({}), () => undefined));

			expect(error).toBeInstanceOf(PluginRegistryError);
			expect((error as Error).message).toContain(SHORT_TYPE);
		});
	});
});

describe("src/index.ts (A1)", () => {
	const source = readFileSync(resolve(__dirname, "../../src/index.ts"), "utf8");

	it("builds the question types from PLUGINS", () => {
		expect(source).toMatch(/\bbuildQuestionTypes\(\s*PLUGINS\b/);
	});

	it("builds them before it opens any connection", () => {
		const built = source.search(/\bbuildQuestionTypes\(/);
		expect(built).toBeGreaterThanOrEqual(0);
		for (const connection of [/\bcreatePostgres\(/, /\bcreateRedisProbe\(/, /\bcreateRequestRedisConnection\(/, /\bcreateRealtime\(/]) {
			const opened = source.search(connection);
			expect(opened, String(connection)).toBeGreaterThan(built);
		}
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

// A3: no route or service names a type. Everything type-specific reaches the
// API through the registry. src/question-types/ itself goes in the
// move-maths slice, so it is not scanned.
describe("the API's source (A3)", () => {
	const sourceRoot = resolve(__dirname, "../../src");
	const files = typeScriptFiles(sourceRoot, sourceRoot).filter((path) => !path.startsWith("question-types"));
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

	it("scans the routes and the services", () => {
		expect(files).toContain(join("routes", "questions.ts"));
		expect(files).toContain(join("services", "responses.ts"));
	});

	it.each(files)("%s imports no question type module", (path) => {
		const imports = importsOf(readFileSync(join(sourceRoot, path), "utf8"));

		expect(imports.filter(({ from }) => from.includes("question-types")).map(({ from }) => from)).toEqual([]);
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

// The sentences of the contract (ADR-015), from @engageed/shared, read by
// name so this file loads before they are exported.
describe("the contract's sentences (A5, A6)", () => {
	const exported = shared as unknown as Record<string, unknown>;

	it("exports QUESTION_TYPE_UNAVAILABLE", () => {
		expect(exported.QUESTION_TYPE_UNAVAILABLE).toBe("This question's type isn't installed.");
	});

	it("exports PREVIEW_NOT_SUPPORTED", () => {
		expect(exported.PREVIEW_NOT_SUPPORTED).toBe("Answers to this question can't be previewed.");
	});
});
