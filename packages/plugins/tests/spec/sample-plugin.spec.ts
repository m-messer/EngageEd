import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PLUGINS } from "../../src/index.js";

/*
 * The sample plugin in examples/plugins/rating stands in for another
 * publisher's (ADR-016): it is built and installed, never bundled. It is not
 * an npm workspace, since every image's npm ci needs the package.json of
 * every workspace, and so no image may name it. Its checks still run with
 * the repository's.
 */

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const SAMPLE_FOLDER = "examples/plugins/rating";

const rootPackage = JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8")) as {
	workspaces: string[];
	scripts: Record<string, string>;
};

describe("the sample plugin", () => {
	it("is not in the list of bundled plugins", () => {
		expect(PLUGINS.length).toBeGreaterThan(0);
		expect(PLUGINS.map(({ type }) => type)).not.toContain("org.example.rating");
	});

	it("is not a workspace", () => {
		expect(rootPackage.workspaces.filter((workspace) => workspace.startsWith("examples"))).toEqual([]);
	});

	it.each(["apps/api/Containerfile", "apps/worker/Containerfile", "apps/web/Containerfile"])("is not copied by %s", (containerfile) => {
		const copies = readFileSync(join(repositoryRoot, containerfile), "utf8")
			.split("\n")
			.filter((line) => line.startsWith("COPY "));

		expect(copies.length).toBeGreaterThan(0);
		// A copy of the whole repository would bring it in without naming it.
		expect(copies.filter((line) => line.includes("examples") || line.split(" ").includes("."))).toEqual([]);
	});

	it.each(["test", "type-check"])("is covered by the repository's %s", (script) => {
		expect(rootPackage.scripts[script]).toContain(`npm run ${script} --prefix ${SAMPLE_FOLDER}`);
	});
});
