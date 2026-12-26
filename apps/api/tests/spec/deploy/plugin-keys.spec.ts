import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// F15, slice store (ADR-016): the install command runs in the API's
// container, so an operator's PLUGIN_TRUSTED_KEYS has to reach it.
function lines(file: string): string[] {
	return readFileSync(new URL(`../../../../../deploy/compose/${file}`, import.meta.url), "utf8").split("\n");
}

/** The lines of one service in docker-compose.yml, from its name to the next service or section. */
function serviceLines(service: string): string[] {
	const all = lines("docker-compose.yml");
	const start = all.indexOf(`  ${service}:`);
	expect(start, `the ${service} service`).toBeGreaterThanOrEqual(0);
	const rest = all.slice(start + 1);
	const end = rest.findIndex((line) => line !== "" && !line.startsWith("   ") && !line.trim().startsWith("#"));
	return rest.slice(0, end === -1 ? undefined : end).map((line) => line.trim());
}

describe("PLUGIN_TRUSTED_KEYS in the compose stack", () => {
	it("is passed to the API, empty unless it is set", () => {
		expect(serviceLines("api")).toContain("PLUGIN_TRUSTED_KEYS: ${PLUGIN_TRUSTED_KEYS:-}");
	});

	it("is described in .env.example, with no key trusted", () => {
		expect(lines(".env.example")).toContain("#PLUGIN_TRUSTED_KEYS=");
	});
});
