// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { WEB_HOST_MODULES } from "@engageed/plugin-sdk";
import type { UserConfig } from "vite";
import { describe, expect, it } from "vitest";
import { importMapPosition, importMapsOf, importMapTargets, scriptHashSource } from "../../importMap";

/*
 * F15, slice host-modules (ADR-016): an installed plugin's browser code
 * imports Vue, Vuetify and the SDK by name, and a static import map in the
 * page points each of WEB_HOST_MODULES at a file of a fixed name under
 * /plugin-host/. The map never changes for a build of the same Vuetify, so
 * the Content-Security-Policy names it by one hash, recomputed here, and
 * otherwise keeps script-src 'self'. Caddy and the dev server send the
 * plugins' own files, under /plugins/, to the API.
 */

const webRoot = resolve(import.meta.dirname, "../../..");
const indexHtml = readFileSync(resolve(webRoot, "index.html"), "utf8");
const caddyfile = readFileSync(resolve(webRoot, "Caddyfile"), "utf8");
// By its path, as the config belongs to the build's own TypeScript project, not the tests'.
const viteConfig = ((await import(/* @vite-ignore */ pathToFileURL(resolve(webRoot, "vite.config.mts")).href)) as { default: UserConfig }).default;

const HOST_FILES = "/plugin-host/";

/** The words of a Caddyfile line, split on spaces and tabs. */
function wordsOf(line: string): string[] {
	return line
		.replaceAll("\t", " ")
		.split(" ")
		.filter((word) => word !== "");
}

/** The Content-Security-Policy Caddy sends with the page, as its directives by name. */
function contentSecurityPolicy(): Map<string, string[]> {
	const marker = 'header Content-Security-Policy "';
	const lines = caddyfile.split("\n").filter((line) => line.includes(marker));
	expect(lines, "one Content-Security-Policy in the Caddyfile").toHaveLength(1);
	const start = lines[0].indexOf(marker) + marker.length;
	const policy = lines[0].slice(start, lines[0].lastIndexOf('"'));
	return new Map(
		policy
			.split(";")
			.map((directive) => wordsOf(directive))
			.filter((words) => words.length > 0)
			.map(([name, ...sources]) => [name, sources]),
	);
}

/** The block a Caddyfile line opens, up to its closing brace. */
function blockOpenedBy(opening: string): string {
	const start = caddyfile.indexOf(opening);
	expect(start, `the Caddyfile has ${opening}`).toBeGreaterThan(-1);
	let depth = 0;
	for (let index = caddyfile.indexOf("{", start); index < caddyfile.length; index += 1) {
		const character = caddyfile.charAt(index);
		if (character === "{") {
			depth += 1;
		} else if (character === "}") {
			depth -= 1;
			if (depth === 0) {
				return caddyfile.slice(start, index + 1);
			}
		}
	}
	return caddyfile.slice(start);
}

describe("the page's import map", () => {
	it("is in the page once, ahead of every module script", () => {
		expect(importMapsOf(indexHtml)).toHaveLength(1);
		expect(importMapPosition(indexHtml)).toBeLessThan(indexHtml.indexOf('<script type="module"'));
	});

	it(`points each module the host gives a plugin, and nothing else, at a file of its own under ${HOST_FILES}`, () => {
		const [map] = importMapsOf(indexHtml);
		expect(map, "an import map").toBeDefined();
		expect(Object.keys(JSON.parse(map ?? "{}"))).toEqual(["imports"]);
		const targets = importMapTargets(map ?? "{}");

		expect(Object.keys(targets).sort()).toEqual([...WEB_HOST_MODULES].sort());
		for (const [specifier, target] of Object.entries(targets)) {
			expect(target.startsWith(HOST_FILES), specifier).toBe(true);
			expect(target.endsWith(".js") || target.endsWith(".mjs"), `${specifier}: ${target}`).toBe(true);
		}
		expect(new Set(Object.values(targets)).size).toBe(WEB_HOST_MODULES.length);
	});
});

describe("the Content-Security-Policy", () => {
	it("allows the import map by its hash and otherwise only the page's own scripts", () => {
		const [map] = importMapsOf(indexHtml);
		expect(map, "an import map").toBeDefined();

		expect(contentSecurityPolicy().get("script-src")).toEqual(["'self'", scriptHashSource(map ?? "")]);
	});

	it("keeps the rest of the policy as it was", () => {
		const policy = contentSecurityPolicy();
		expect(policy.get("default-src")).toEqual(["'self'"]);
		expect(policy.get("object-src")).toEqual(["'none'"]);
		expect(policy.get("base-uri")).toEqual(["'self'"]);
	});
});

describe("Caddy", () => {
	it("sends the installed plugins' files to the API, as it does /api", () => {
		const matcher = caddyfile
			.split("\n")
			.map((line) => wordsOf(line))
			.find((words) => words[0]?.startsWith("@") && words[1] === "path" && words.includes("/plugins/*"));
		expect(matcher, "a path matcher in the Caddyfile that takes /plugins/*").toBeDefined();

		const handled = blockOpenedBy(`handle ${matcher?.[0]} {`);
		expect(handled).toContain("reverse_proxy");
		expect(handled).not.toContain("file_server");
		expect(handled).not.toContain("try_files");
	});
});

describe("the dev server", () => {
	type Proxy = Record<string, { target?: string }>;
	const proxies = {
		server: (viteConfig.server?.proxy ?? {}) as Proxy,
		preview: (viteConfig.preview?.proxy ?? {}) as Proxy,
	};

	it.each(["server", "preview"] as const)("sends /plugins to the API in %s, as it does /api", (name) => {
		const proxy = proxies[name];
		expect(proxy["/api"]?.target).toBeDefined();
		const key = ["/plugins", "/plugins/"].find((path) => proxy[path] !== undefined);
		expect(key, "a proxy for /plugins").toBeDefined();
		expect(proxy[key ?? ""]?.target).toBe(proxy["/api"]?.target);
	});
});
