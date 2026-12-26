import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { init, parse } from "es-module-lexer";
import type { ArchiveFiles } from "../../src/index.js";
import { textOf } from "./archives.js";

/*
 * Reads and loads what a build gave, as a host would. The loading goes
 * through Node's own require, which Vitest leaves alone, so a built plugin
 * and these tests share one copy of the SDK's classes, as a plugin and the
 * API do.
 */

await init;

export const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

const nodeRequire = createRequire(import.meta.url);

/** The SDK's entries as the host has them. */
export const hostSdk = nodeRequire("@engageed/plugin-sdk") as typeof import("@engageed/plugin-sdk");
export const hostServerSdk = nodeRequire("@engageed/plugin-sdk/server") as typeof import("@engageed/plugin-sdk/server");
export const hostWebSdk = nodeRequire("@engageed/plugin-sdk/web") as typeof import("@engageed/plugin-sdk/web");

const temporaryFolders: string[] = [];

/** A new empty folder outside the repository, which `removeTemporaryFolders` takes away. */
export function temporaryFolder(): string {
	const folder = mkdtempSync(join(tmpdir(), "engageed-plugin-build-"));
	temporaryFolders.push(folder);
	return folder;
}

export function removeTemporaryFolders(): void {
	for (const folder of temporaryFolders.splice(0)) {
		rmSync(folder, { recursive: true, force: true });
	}
}

/** One import of a module: what it names, undefined when that is only known at run time, and whether it runs on demand. */
export interface ModuleImport {
	specifier: string | undefined;
	dynamic: boolean;
}

/** Every import and re-export in a module's code. */
export function importsIn(code: string): ModuleImport[] {
	const [imports] = parse(code);
	// The lexer lists import.meta too, which imports nothing.
	return imports.filter((found) => found.d !== -2).map((found) => ({ specifier: found.n, dynamic: found.d >= 0 }));
}

/** The text of one of a build's files, failing with its name when the build has none. */
export function fileText(files: ArchiveFiles, name: string): string {
	const contents = files.get(name);
	if (contents === undefined) {
		throw new Error(`The build has no ${name}, only ${[...files.keys()].join(", ")}.`);
	}
	return textOf(contents);
}

/** The names of a build's browser modules: the web entry and its chunks. */
export function webModuleNames(files: ArchiveFiles): string[] {
	return [...files.keys()].filter((name) => name.endsWith(".mjs") && name !== "server.mjs");
}

/**
 * Loads one of a build's entries from a folder where Node finds only the
 * given host packages, so an entry that relies on anything else fails, and
 * gives its default export.
 */
export function loadDefaultExport(files: ArchiveFiles, entry: "server.mjs" | "web.mjs", hostPackages: readonly string[]): unknown {
	const folder = temporaryFolder();
	for (const [name, contents] of files) {
		writeFileSync(join(folder, name), contents);
	}
	for (const name of hostPackages) {
		const link = join(folder, "node_modules", name);
		mkdirSync(dirname(link), { recursive: true });
		symlinkSync(join(repositoryRoot, "node_modules", name), link);
	}
	return (nodeRequire(join(folder, entry)) as { default?: unknown }).default;
}
