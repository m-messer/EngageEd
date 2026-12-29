import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/*
 * An app's image holds only what its Containerfile names, and npm installs
 * only what the package.json of a workspace names, while in the repository
 * every workspace is within reach. So an app that takes up a package of ours
 * and forgets either works everywhere but in its image (F15, slice servers).
 * The plugins are held to their own rule in workspaces.spec.ts.
 */

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

type PackageManifest = { name: string; dependencies?: Record<string, string> };

const manifestIn = (folder: string) => JSON.parse(readFileSync(join(repositoryRoot, folder, "package.json"), "utf8")) as PackageManifest;

/** The folder of each of our packages, by its name. */
const packageFolders = new Map(
	readdirSync(join(repositoryRoot, "packages"), { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => [manifestIn(`packages/${entry.name}`).name, `packages/${entry.name}`]),
);

/** Our packages among a workspace's dependencies, and theirs in turn. */
function packagesNeededBy(folder: string, found = new Set<string>()): Set<string> {
	for (const name of Object.keys(manifestIn(folder).dependencies ?? {})) {
		const dependency = packageFolders.get(name);
		if (dependency !== undefined && !found.has(name)) {
			found.add(name);
			packagesNeededBy(dependency, found);
		}
	}
	return found;
}

function sourceFiles(directory: string): string[] {
	return readdirSync(directory).flatMap((name) => {
		const path = join(directory, name);
		return statSync(path).isDirectory() ? sourceFiles(path) : [path];
	});
}

/** Our packages that a workspace's source imports, whichever of their entries. */
function packagesImportedBy(folder: string): Set<string> {
	const specifiers = sourceFiles(join(repositoryRoot, folder, "src")).flatMap((file) =>
		ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles.map(({ fileName }) => fileName),
	);
	return new Set([...packageFolders.keys()].filter((name) => specifiers.some((specifier) => specifier === name || specifier.startsWith(`${name}/`))));
}

describe.each(["apps/api", "apps/worker"])("the image of %s", (app) => {
	const lines = readFileSync(join(repositoryRoot, app, "Containerfile"), "utf8").split("\n");
	const needed = [...packagesNeededBy(app)];

	it("can run the installed plugins", () => {
		expect(needed).toContain("@engageed/plugin-host");
	});

	it("has every package of ours its source imports among the app's dependencies", () => {
		const declared = Object.keys(manifestIn(app).dependencies ?? {});
		for (const name of packagesImportedBy(app)) {
			expect(declared, `${app} imports ${name}`).toContain(name);
		}
	});

	it("installs and builds every package the app needs", () => {
		const commands = lines.filter((line) => line.startsWith("RUN npm "));
		expect(commands).toHaveLength(3);
		for (const command of commands) {
			const words = command.split(" ");
			for (const name of needed) {
				expect(words, command).toContain(name);
			}
		}
	});

	it("builds each package after the ones it needs", () => {
		const words = lines.find((line) => line.startsWith("RUN npm run build "))?.split(" ") ?? [];
		for (const name of needed) {
			for (const dependency of packagesNeededBy(packageFolders.get(name) ?? "")) {
				expect(words.indexOf(dependency), `${dependency} before ${name}`).toBeLessThan(words.indexOf(name));
			}
		}
	});

	it("is given each one's source to build and its built files to run", () => {
		for (const name of needed) {
			const folder = packageFolders.get(name);
			expect(lines).toContain(`COPY ${folder} /app/${folder}`);
			expect(lines).toContain(`COPY --from=build /app/${folder}/dist /app/${folder}/dist`);
		}
	});
});
