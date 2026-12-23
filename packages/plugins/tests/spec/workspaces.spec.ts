import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * Adding a bundled question type is one workspace under plugins/ and one
 * line in PLUGINS (ADR-015). So nothing else may name a plugin's workspace:
 * the root's build:packages and every Containerfile select the plugins by
 * their folder, `-w plugins`, which npm reads as every workspace inside it.
 * These tests read each plugin's package.json and check, with npm's own rule
 * for a workspace filter, that every one is selected, built after the SDK
 * and before the list that imports it: npm runs the selected workspaces in
 * the order of the filters that select them.
 */

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

interface Workspace {
	name: string;
	folder: string;
}

const pluginWorkspaces: Workspace[] = readdirSync(join(repositoryRoot, "plugins"), { withFileTypes: true })
	.filter((entry) => entry.isDirectory())
	.map((entry) => {
		const folder = join("plugins", entry.name);
		const manifest = JSON.parse(readFileSync(join(repositoryRoot, folder, "package.json"), "utf8")) as { name: string };
		return { name: manifest.name, folder };
	});

const containerfiles = ["apps/api/Containerfile", "apps/worker/Containerfile", "apps/web/Containerfile"];

/** The workspace filters of an npm command line, in order: each `-w <filter>` or `--workspace=<filter>`. */
function workspaceFilters(commandLine: string): string[] {
	const words = commandLine.replaceAll("\t", " ").split(" ").filter((word) => word !== "");
	const filters: string[] = [];
	words.forEach((word, index) => {
		if ((word === "-w" || word === "--workspace") && index + 1 < words.length) {
			filters.push(words[index + 1]);
		} else if (word.startsWith("--workspace=")) {
			filters.push(word.slice("--workspace=".length));
		}
	});
	return filters;
}

/**
 * Whether npm selects the workspace for the filter, run from the repository
 * root: the filter is its name, its folder, or the folder it sits directly in.
 */
function selects(filter: string, workspace: Workspace): boolean {
	return (
		filter === workspace.name ||
		normalize(filter) === normalize(workspace.folder) ||
		join(dirname(workspace.folder), "/") === join(filter, "/")
	);
}

/** The position of the first filter that selects the workspace, or -1. */
function positionOf(filters: string[], workspace: Workspace): number {
	return filters.findIndex((filter) => selects(filter, workspace));
}

/** Whether a Containerfile line is a RUN of this npm command. */
function runs(line: string, command: string): boolean {
	return line === `RUN npm ${command}` || line.startsWith(`RUN npm ${command} `);
}

/** The lines of each build stage: from each FROM line to the next. */
function stagesOf(lines: string[]): string[][] {
	const stages: string[][] = [];
	for (const line of lines) {
		if (line.startsWith("FROM ")) {
			stages.push([]);
		}
		stages.at(-1)?.push(line);
	}
	return stages;
}

const sdk: Workspace = { name: "@engageed/plugin-sdk", folder: "packages/plugin-sdk" };
const list: Workspace = { name: "@engageed/plugins", folder: "packages/plugins" };

/** Checks that the filters select every plugin, after the SDK and before the list, and name none of them. */
function expectEveryPluginSelected(filters: string[], where: string): void {
	for (const plugin of pluginWorkspaces) {
		const position = positionOf(filters, plugin);
		expect(position, `${where} selects ${plugin.name}`).toBeGreaterThanOrEqual(0);
		expect(position, `${where} builds ${plugin.name} after the SDK`).toBeGreaterThan(positionOf(filters, sdk));
		const listPosition = positionOf(filters, list);
		if (listPosition >= 0) {
			expect(position, `${where} builds ${plugin.name} before @engageed/plugins`).toBeLessThan(listPosition);
		}
		expect(filters, `${where} selects the plugins by their folder, not ${plugin.name} by name`).not.toContain(plugin.name);
	}
}

describe("the plugin workspaces", () => {
	it("are found under plugins/", () => {
		expect(pluginWorkspaces.length).toBeGreaterThan(0);
	});

	it("are all built by the root's build:packages, by their folder", () => {
		const rootManifest = JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8")) as {
			scripts: Record<string, string>;
		};

		expectEveryPluginSelected(workspaceFilters(rootManifest.scripts["build:packages"]), "build:packages");
	});

	describe.each(containerfiles)("in %s", (containerfile) => {
		const lines = readFileSync(join(repositoryRoot, containerfile), "utf8").split("\n");

		it("are all installed and built wherever @engageed/plugins is", () => {
			const npmLines = lines.filter((line) => runs(line, "ci") || runs(line, "run build"));
			const withList = npmLines.filter((line) => positionOf(workspaceFilters(line), list) >= 0);
			for (const line of withList) {
				expectEveryPluginSelected(workspaceFilters(line), `${containerfile}: ${line}`);
			}
		});

		it("are all installed and built, by their folder, wherever any one of them is", () => {
			const npmLines = lines.filter((line) => /^RUN npm (ci|run build)\b/.test(line));
			const withPlugin = npmLines.filter((line) => pluginWorkspaces.some((plugin) => positionOf(workspaceFilters(line), plugin) >= 0));
			for (const line of withPlugin) {
				expectEveryPluginSelected(workspaceFilters(line), `${containerfile}: ${line}`);
			}
		});

		it("have every package.json copied into each stage that runs npm ci", () => {
			const stages = stagesOf(lines).filter((stage) => stage.some((line) => runs(line, "ci")));
			for (const stage of stages) {
				expect(stage).toContain("COPY --parents plugins/*/package.json /app/");
			}
		});

		it("pins a Dockerfile syntax that has COPY --parents, on its first line", () => {
			// COPY --parents left the labs channel in docker/dockerfile 1.20.0; an exact version keeps every build on the same frontend.
			const prefix = "# syntax=docker/dockerfile:";
			expect(lines[0].startsWith(prefix), `${containerfile} starts with a # syntax line`).toBe(true);
			const parts = lines[0].slice(prefix.length).split(".").map(Number);
			expect(parts.length === 3 && parts.every(Number.isInteger), `${containerfile} pins an exact version`).toBe(true);
			const [major, minor] = parts;
			expect(major > 1 || (major === 1 && minor >= 20)).toBe(true);
		});
	});
});
