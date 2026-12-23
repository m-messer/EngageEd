import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { RESERVED_CHECKER_VARIABLES } from "@engageed/plugin-sdk/server";
import { shortCheckedPlugin } from "@engageed/plugin-sdk/testing";
import { mcqServerPlugin, PLUGINS } from "@engageed/plugins";
import { loadConfig } from "../../src/config";

/*
 * loadConfig hands each checked plugin every CHECKER_<envName>_<KEY>
 * variable that is set (ADR-015). That reading is unambiguous only because
 * the registry, which loadConfig builds first, refuses an envName that would
 * read a variable core keeps for itself (RESERVED_CHECKER_VARIABLES, from
 * the SDK) or one that shares variables with another plugin's. These specs
 * pin the reading to those same names, so neither side can drift alone.
 */

const COMPOSE_FILES = ["docker-compose.yml", "checkers-test.yml"].map((name) =>
	resolve(__dirname, "../../../../deploy/compose", name),
);

/** Every CHECKER_ variable a compose file names, by what follows `CHECKER_`. */
function composeCheckerVariables(): string[] {
	const names = new Set<string>();
	for (const file of COMPOSE_FILES) {
		for (const match of readFileSync(file, "utf8").matchAll(/\bCHECKER_([A-Z0-9_]*[A-Z0-9])\b/g)) {
			names.add(match[1]);
		}
	}
	return [...names].sort();
}

/** The installed checked plugins' envNames. */
const INSTALLED_ENV_NAMES = PLUGINS.flatMap((plugin) => (plugin.checked === undefined ? [] : [plugin.checked.envName]));

/** Whether a variable, by what follows `CHECKER_`, is one of a plugin's with this envName. */
function readByPlugin(variable: string, envName: string): boolean {
	return variable.startsWith(`${envName}_`);
}

/** A value each reserved variable would take under the compose stack. */
const RESERVED_VALUES: Record<string, string> = {
	TIMEOUT_MS: "5000",
	BACKEND: "checker-maths-expression",
	FUNCTION_TIMEOUT_SECONDS: "3",
	QUEUE_TIMEOUT: "6s",
	TEST_PORT: "8090",
	PREVIEW_QUEUE_TIMEOUT: "1500ms",
	PREVIEW_REPLICAS: "2",
	PREVIEW_TEST_PORT: "8092",
};

describe("the checker variables loadConfig reads (F14, ADR-015)", () => {
	it("has a compose value for each reserved variable, so the specs below set them all", () => {
		expect(Object.keys(RESERVED_VALUES).sort()).toEqual([...RESERVED_CHECKER_VARIABLES].sort());
	});

	it("finds every CHECKER_ variable of the compose files either reserved or an installed plugin's", () => {
		const strays = composeCheckerVariables().filter(
			(variable) =>
				!RESERVED_CHECKER_VARIABLES.includes(variable) &&
				!INSTALLED_ENV_NAMES.some((envName) => readByPlugin(variable, envName)),
		);

		expect(strays).toEqual([]);
	});

	it("hands no installed plugin a variable core keeps for itself", () => {
		const env = Object.fromEntries(Object.entries(RESERVED_VALUES).map(([name, value]) => [`CHECKER_${name}`, value]));

		const config = loadConfig(env);

		expect(config.checkerConfigByType).toEqual({ "io.github.m-messer.engageed.maths-expression": {}, "io.github.m-messer.engageed.stack": {} });
	});

	it("hands a plugin core has never heard of none of them either", () => {
		const env = Object.fromEntries(Object.entries(RESERVED_VALUES).map(([name, value]) => [`CHECKER_${name}`, value]));

		const config = loadConfig(env, [mcqServerPlugin, shortCheckedPlugin]);

		expect(Object.values(config.checkerConfigByType)).toEqual([{}]);
	});

	it("hands the STACK plugin compose's CHECKER_STACK_TEST_PORT as TEST_PORT, which its options ignore", () => {
		const config = loadConfig({ CHECKER_STACK_TEST_PORT: "8091" });

		expect(config.checkerConfigByType["io.github.m-messer.engageed.stack"]).toEqual({ TEST_PORT: "8091" });
	});
});
