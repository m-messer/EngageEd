import { INSTALLED_PLUGINS_HEADER, type InstalledPlugin, type InstalledPluginsResponse } from "@engageed/shared";
import type { WebQuestionPlugin } from "@engageed/plugin-sdk/web";
import { expect, vi } from "vitest";
import * as registry from "../src/question-types";
import { fakeWebPlugin, type FakeLoaders } from "./fakePlugins";
import { deferred } from "./utils";

// Plugins installed while the app runs (ADR-016), for the specs of slice 7
// of F15. The API lists them at `GET /api/plugins`, and every response
// carries a digest of that list in INSTALLED_PLUGINS_HEADER. The browser
// imports each one's web code from `pluginFilePath(plugin, "web.mjs")`; a
// spec serves that file with `vi.mock` on the path, whose factory calls
// `servePluginModule` below, so the import the app makes at run time gets a
// fake web plugin this spec controls.

/** `GET /api/plugins`: public, as students never sign in. */
export const PLUGINS_LIST_URL = "/api/plugins";

/** What the registry adds for installed plugins, which slice 7 builds. */
interface InstalledRegistry {
	refreshInstalledPlugins(): Promise<void>;
}

/**
 * `refreshInstalledPlugins` from src/question-types: reads the installed
 * list again and loads what is new. Read off the module so the spec fails on
 * its absence, not on an import.
 */
export function refreshInstalledPlugins(): Promise<void> {
	const refresh = (registry as unknown as Partial<InstalledRegistry>).refreshInstalledPlugins;
	expect(refresh, "src/question-types exports refreshInstalledPlugins").toBeTypeOf("function");
	return refresh ? refresh() : Promise.resolve();
}

/** One listed plugin, at version 1.0.0 with no stylesheet unless given. */
export function installedPlugin(id: string, overrides: Partial<Omit<InstalledPlugin, "id">> = {}): InstalledPlugin {
	return { id, version: "1.0.0", stylesheet: false, hash: "h1", ...overrides };
}

let axiosHeaders: Promise<typeof import("axios").AxiosHeaders> | undefined;

/** Response headers as axios gives them, carrying the installed plugins' digest when one is given. */
export async function headersWith(digest: string | undefined): Promise<InstanceType<typeof import("axios").AxiosHeaders>> {
	axiosHeaders ??= vi.importActual<typeof import("axios")>("axios").then((actual) => actual.AxiosHeaders);
	const AxiosHeaders = await axiosHeaders;
	// A browser's response headers reach axios in lower case.
	return new AxiosHeaders(digest === undefined ? {} : { [INSTALLED_PLUGINS_HEADER.toLowerCase()]: digest });
}

/** A successful axios response to `url` with `data`, carrying `digest`. */
export async function responseOf(url: string, data: unknown, digest: string | undefined, status = 200) {
	return { status, statusText: "OK", data, headers: await headersWith(digest), config: { url } };
}

/** The installed list, as `GET /api/plugins` answers it. */
export async function pluginsListResponse(list: InstalledPluginsResponse) {
	return responseOf(PLUGINS_LIST_URL, list, list.digest);
}

/** What a spec makes of a plugin's web code before the app imports it. */
interface Served {
	/** The plugin's type, and id: the file's key unless given, which differs for a second version. */
	type: string;
	label: string;
	loaders: Partial<FakeLoaders>;
	/** Changes the plugin the module exports, to serve a malformed one. */
	shape?: (plugin: WebQuestionPlugin) => unknown;
	/** The module fails to evaluate, as a broken or unreachable file does. */
	fails?: boolean;
}

const served = new Map<string, Served>();
const imported: string[] = [];

/** Says what the web code under `key` (the type, unless the spec serves two versions) gives once the app imports it. */
export function servePlugin(key: string, options: Partial<Served> = {}): void {
	served.set(key, {
		type: options.type ?? key,
		label: options.label ?? "Installed",
		loaders: options.loaders ?? {},
		shape: options.shape,
		fails: options.fails,
	});
}

/** The keys of the web code the app has imported, in order. */
export function importedPlugins(): readonly string[] {
	return [...imported];
}

/**
 * The module the app gets for the web code under `key`: its default export
 * is the plugin, as the archive's build writes it. Called from a spec's
 * `vi.mock` factory for the file's path.
 */
export async function servePluginModule(key: string): Promise<{ default: unknown }> {
	imported.push(key);
	const options = served.get(key) ?? { type: key, label: "Installed", loaders: {} };
	if (options.fails) {
		throw new Error(`The web code of ${options.type} failed to load.`);
	}
	const plugin = fakeWebPlugin(options.type, options.loaders, options.label);
	return { default: options.shape ? options.shape(plugin) : plugin };
}

/**
 * Fires `load` on every stylesheet the page links from now on, as a browser
 * does once it has fetched one; jsdom fetches nothing. Returns a function
 * that stops.
 */
export function loadEveryStylesheet(): () => void {
	const observer = new MutationObserver((changes) => {
		for (const change of changes) {
			for (const node of change.addedNodes) {
				if (node instanceof HTMLLinkElement && node.rel === "stylesheet") {
					queueMicrotask(() => node.dispatchEvent(new Event("load")));
				}
			}
		}
	});
	observer.observe(document.head, { childList: true });
	return () => observer.disconnect();
}

/** The stylesheets the page links, by their href. */
export function linkedStylesheets(): string[] {
	return [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].map((link) => link.getAttribute("href") ?? "");
}

/** A reply the spec gives later: the promise a mock returns, and how to settle it. */
export function heldReply<Value>() {
	const held = deferred<Value>();
	let reject!: (reason: unknown) => void;
	const promise = new Promise<Value>((resolve, fail) => {
		held.promise.then(resolve);
		reject = fail;
	});
	return { promise, resolve: (value: Value) => held.resolve(value), reject };
}
