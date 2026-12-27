import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RESERVED_CHECKER_VARIABLES } from "@engageed/plugin-sdk/server";
import { PLUGINS } from "@engageed/plugins";

// F15, slice checker-settings (ADR-016): an installed plugin's checker takes
// its settings from the install command, so the compose stack passes the API
// and the worker only the bundled checkers' CHECKER_* variables, and the hosts
// an installed checker's URL may name.
function lines(file: string): string[] {
	return readFileSync(new URL(`../../../../../deploy/compose/${file}`, import.meta.url), "utf8").split("\n");
}

/** The lines under a heading of docker-compose.yml, from it to the next heading as deeply indented, trimmed. */
function blockLines(heading: string): string[] {
	const all = lines("docker-compose.yml");
	const start = all.indexOf(heading);
	expect(start, heading).toBeGreaterThanOrEqual(0);
	const indent = heading.length - heading.trimStart().length;
	const rest = all.slice(start + 1);
	const end = rest.findIndex(
		(line) => line.trim() !== "" && !line.trim().startsWith("#") && line.length - line.trimStart().length <= indent,
	);
	return rest.slice(0, end === -1 ? undefined : end).map((line) => line.trim());
}

/** What a service is given, its own lines and those of the environment the backends share. */
function environmentOf(service: string): string[] {
	return [...blockLines("x-backend-environment: &backend-environment"), ...blockLines(`  ${service}:`)];
}

/** The names of the CHECKER_* variables among the lines. */
function checkerVariablesIn(serviceLines: readonly string[]): string[] {
	return serviceLines.filter((line) => line.startsWith("CHECKER_")).map((line) => line.slice(0, line.indexOf(":")));
}

describe("checker settings in the compose stack", () => {
	it.each(["api", "worker"])("passes PLUGIN_CHECKER_HOSTS to the %s, empty unless it is set", (service) => {
		expect(environmentOf(service)).toContain("PLUGIN_CHECKER_HOSTS: ${PLUGIN_CHECKER_HOSTS:-}");
	});

	it("describes PLUGIN_CHECKER_HOSTS in .env.example, with no host allowed", () => {
		expect(lines(".env.example")).toContain("#PLUGIN_CHECKER_HOSTS=");
	});

	it.each(["api", "worker", "migrate"])("passes the %s no CHECKER_* variable but core's and the bundled checkers'", (service) => {
		const bundledPrefixes = PLUGINS.flatMap(({ checked }) => (checked === undefined ? [] : [`CHECKER_${checked.envName}_`]));
		const reserved = RESERVED_CHECKER_VARIABLES.map((variable) => `CHECKER_${variable}`);

		const strangers = checkerVariablesIn(environmentOf(service)).filter(
			(name) => !reserved.includes(name) && !bundledPrefixes.some((prefix) => name.startsWith(prefix)),
		);

		expect(strangers).toEqual([]);
	});
});
