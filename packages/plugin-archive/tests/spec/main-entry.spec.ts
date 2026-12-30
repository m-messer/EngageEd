import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { importsIn, removeTemporaryFolders, repositoryRoot, temporaryFolder } from "../support/built.js";

/*
 * The API and the worker read archives with this package's main entry and
 * run them with its load entry, so neither entry nor their images may bring in
 * the tools the build entry needs (ADR-016).
 */

const packageRoot = join(repositoryRoot, "packages/plugin-archive");

/** Whether a module or package is one of the build's tools. */
function isBuildTool(name: string): boolean {
	return ["vite", "@vitejs/plugin-vue", "vite-plugin-vuetify", "rollup", "esbuild"].some((tool) => name === tool || name.startsWith(`${tool}/`));
}

/** Every module outside the package that a built entry imports, itself or through the package's other modules. */
function reachedFrom(entry: string): string[] {
	const outside = new Set<string>();
	const files = new Set([join(packageRoot, "dist", entry)]);
	for (const file of files) {
		for (const { specifier } of importsIn(readFileSync(file, "utf8"))) {
			if (specifier === undefined) {
				continue;
			}
			if (specifier.startsWith(".")) {
				files.add(join(dirname(file), specifier));
			} else {
				outside.add(specifier);
			}
		}
	}
	return [...outside];
}

/** The arguments of the npm command that installs an image's production packages. */
function productionInstall(containerfile: string): string[] {
	const line = readFileSync(join(repositoryRoot, containerfile), "utf8")
		.split("\n")
		.find((candidate) => candidate.startsWith("RUN npm ci ") && candidate.includes("--omit=dev"));
	if (line === undefined) {
		throw new Error(`${containerfile} installs no production packages.`);
	}
	return line.slice("RUN npm ".length).split(" ");
}

/**
 * The major version of Node an image runs, from its last FROM line, such as
 * 24 for node:24.22.3-alpine3.24. Its npm comes with it.
 */
function imageNodeMajor(containerfile: string): string {
	const line = readFileSync(join(repositoryRoot, containerfile), "utf8")
		.split("\n")
		.filter((candidate) => candidate.startsWith("FROM node:"))
		.at(-1);
	if (line === undefined) {
		throw new Error(`${containerfile} does not run on a node image.`);
	}
	return line.slice("FROM node:".length).split(".")[0];
}

/** Whether this test runs on the same major version of Node, and so of npm, as the image. */
function runsLikeImage(containerfile: string): boolean {
	return process.versions.node.split(".")[0] === imageNodeMajor(containerfile);
}

/** A copy of what an image has when it runs npm ci: the lock file and each workspace's package.json. */
function manifestsOnly(): string {
	const folder = temporaryFolder();
	const workspaces = ["packages", "plugins", "apps"].flatMap((parent) =>
		readdirSync(join(repositoryRoot, parent)).map((name) => join(parent, name)),
	);
	for (const file of ["package.json", "package-lock.json", ...[...workspaces, "e2e"].map((workspace) => join(workspace, "package.json"))]) {
		mkdirSync(dirname(join(folder, file)), { recursive: true });
		cpSync(join(repositoryRoot, file), join(folder, file));
	}
	return folder;
}

afterAll(() => {
	removeTemporaryFolders();
});

describe("the package's entries", () => {
	it("reach the bundler from the build entry only", () => {
		expect(reachedFrom("build.js").filter(isBuildTool)).toContain("vite");
		expect(reachedFrom("index.js")).toContain("tar-stream");
		expect(reachedFrom("index.js").filter(isBuildTool)).toEqual([]);
		expect(reachedFrom("load.js").filter(isBuildTool)).toEqual([]);
	});

	it("leave the build's tools to whoever builds a plugin: none is a dependency", () => {
		const { dependencies } = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { dependencies: Record<string, string> };

		expect(Object.keys(dependencies).filter(isBuildTool)).toEqual([]);
	});
});

describe("the production packages", () => {
	const containerfiles = ["apps/api/Containerfile", "apps/worker/Containerfile"];

	it.each(containerfiles)("of %s come from a node image whose version can be read", (containerfile) => {
		expect(imageNodeMajor(containerfile)).not.toBe("");
	});

	it.for(containerfiles)("of %s hold none of the build's tools", (containerfile, context) => {
		// npm 10, which comes with Node 22, installs optional peers that --omit=peer leaves out under npm 11,
		// so the install is tried only with the npm the image itself has.
		if (!runsLikeImage(containerfile)) {
			context.skip(`${containerfile} runs Node ${imageNodeMajor(containerfile)}, and this run has ${process.versions.node}.`);
		}
		const { status, stdout, stderr } = spawnSync("npm", [...productionInstall(containerfile), "--dry-run", "--offline", "--loglevel=notice"], {
			cwd: manifestsOnly(),
			encoding: "utf8",
		});

		expect(status, stderr).toBe(0);
		const added = stdout
			.split("\n")
			.filter((line) => line.startsWith("add "))
			.map((line) => line.split(" ")[1]);
		expect(added).toContain("tar-stream");
		expect(added.filter(isBuildTool)).toEqual([]);
	});
});
