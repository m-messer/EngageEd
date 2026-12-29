/**
 * question-types/installed.ts
 *
 * Loads the web parts of the plugins installed while the app runs (ADR-016)
 * into the registry, beside the bundled types. Imported only when the
 * installed list is read, so none of it is in the page's first load.
 *
 * For each listed plugin it does not have at that version, it links the
 * host stylesheet, then the plugin's own `web.css` when it has one, then
 * imports its web code from its file and takes the default export. The
 * plugin goes through the SDK's registry checks against the types already
 * registered. One that fails to load or is refused is left out and logged
 * by its id, and every other type is untouched. The list's request and each
 * plugin's load are given `PLUGIN_LOAD_TIMEOUT_MS`, and a plugin still
 * loading then counts as failed, so one stalled file never holds the API
 * responses that wait for the list.
 */

import { type InstalledPlugin, installedPluginsResponseSchema, pluginFilePath } from "@engageed/shared";
import { createWebRegistry, type WebQuestionPlugin } from "@engageed/plugin-sdk/web";
import axios from "axios";
import { JSON_READ } from "@/api/client";
import { HOST_STYLESHEET, loadHostStyles, PLUGIN_LOAD_TIMEOUT_MS } from "./hostStyles";
import { INSTALLED_PLUGINS_URL, type RegisteredQuestionType } from ".";

/** What this page loaded for one installed plugin. */
interface Loaded {
	listed: InstalledPlugin;
	plugin: RegisteredQuestionType;
	/** The plugin's own stylesheet, while it is linked. */
	stylesheet?: HTMLLinkElement;
}

/** The installed plugins in the registry, by id. */
const loadedPlugins = new Map<string, Loaded>();

function sameVersion(left: InstalledPlugin, right: InstalledPlugin): boolean {
	return left.version === right.version && left.hash === right.hash;
}

/** Settles as `work` does, or rejects once the time limit has passed, after calling `onTimeout`. */
function withinTimeLimit<Value>(work: Promise<Value>, onTimeout?: () => void): Promise<Value> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			onTimeout?.();
			reject(new Error(`It did not load within ${PLUGIN_LOAD_TIMEOUT_MS} ms.`));
		}, PLUGIN_LOAD_TIMEOUT_MS);
	});
	return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Links a stylesheet after the installed plugins' styles and ahead of the
 * app's own, and settles once it has loaded. Once `signal` aborts, the
 * stylesheet is unlinked, whether it had loaded or not.
 */
function linkStylesheet(href: string, signal: AbortSignal): Promise<HTMLLinkElement> {
	return new Promise((resolve, reject) => {
		const link = document.createElement("link");
		link.rel = "stylesheet";
		link.href = href;
		link.dataset.installedPlugin = "";
		link.addEventListener("load", () => resolve(link), { once: true });
		link.addEventListener("error", () => {
			link.remove();
			reject(new Error(`The stylesheet ${href} could not be loaded.`));
		}, { once: true });
		signal.addEventListener("abort", () => {
			link.remove();
			reject(new Error(`The stylesheet ${href} did not load in time.`));
		}, { once: true });
		const linked = [...document.head.querySelectorAll("link[data-installed-plugin]")];
		const after = linked.at(-1) ?? document.head.querySelector(`link[href="${HOST_STYLESHEET}"]`);
		const firstOwn = after ? after.nextSibling : document.head.querySelector('style, link[rel="stylesheet"]');
		document.head.insertBefore(link, firstOwn);
	});
}

/** The plugin a listed plugin's web code gives, with its stylesheets loaded first; `signal` aborts once it has taken too long. */
async function loadPlugin(listed: InstalledPlugin, signal: AbortSignal): Promise<Loaded> {
	await loadHostStyles();
	const stylesheet = listed.stylesheet ? await linkStylesheet(pluginFilePath(listed, "web.css"), signal) : undefined;
	try {
		const module = (await import(/* @vite-ignore */ pluginFilePath(listed, "web.mjs"))) as { default?: unknown };
		const plugin = module.default as RegisteredQuestionType | undefined;
		if (plugin?.type !== listed.id) {
			throw new Error(`Its web code is not the plugin ${listed.id}.`);
		}
		return { listed, plugin, stylesheet };
	} catch (error) {
		stylesheet?.remove();
		throw error;
	}
}

/** Whether the SDK's registry takes `candidate` beside `accepted`; logs why not when it does not. */
function passesChecks(accepted: readonly RegisteredQuestionType[], candidate: RegisteredQuestionType): boolean {
	try {
		createWebRegistry([...accepted, candidate] as unknown as WebQuestionPlugin[]);
		return true;
	} catch (error) {
		console.error(`The installed question type ${candidate.type} was left out.`, error);
		return false;
	}
}

/**
 * Reads the installed list and brings `registry` in step with it, recording
 * in `failed` the plugins whose web code could not be loaded. Resolves with
 * the list's digest, or undefined when the list could not be read; never
 * rejects.
 */
export async function readInstalledPlugins(registry: Map<string, RegisteredQuestionType>, failed: Set<string>): Promise<string | undefined> {
	let listed: InstalledPlugin[];
	let digest: string;
	try {
		const response = await withinTimeLimit(axios.get(INSTALLED_PLUGINS_URL, { ...JSON_READ, timeout: PLUGIN_LOAD_TIMEOUT_MS }));
		({ digest, plugins: listed } = installedPluginsResponseSchema.parse(response.data));
	} catch {
		return undefined;
	}

	const attempts = await Promise.all(listed.map(async (plugin) => {
		const current = loadedPlugins.get(plugin.id);
		if (current && sameVersion(current.listed, plugin)) {
			return current;
		}
		try {
			const tookTooLong = new AbortController();
			return await withinTimeLimit(loadPlugin(plugin, tookTooLong.signal), () => tookTooLong.abort());
		} catch (error) {
			console.error(`The installed question type ${plugin.id} could not be loaded.`, error);
			return plugin.id;
		}
	}));

	for (const [id, current] of loadedPlugins) {
		if (registry.get(id) === current.plugin) {
			registry.delete(id);
		}
	}
	const accepted = [...registry.values()];
	const kept = new Map<string, Loaded>();
	failed.clear();
	for (const attempt of attempts) {
		if (typeof attempt === "string") {
			failed.add(attempt);
		} else if (passesChecks(accepted, attempt.plugin)) {
			accepted.push(attempt.plugin);
			registry.set(attempt.plugin.type, attempt.plugin);
			kept.set(attempt.plugin.type, attempt);
		} else {
			failed.add(attempt.listed.id);
		}
	}
	const keptLoads = new Set(kept.values());
	for (const load of [...loadedPlugins.values(), ...attempts]) {
		if (typeof load !== "string" && !keptLoads.has(load)) {
			load.stylesheet?.remove();
		}
	}
	loadedPlugins.clear();
	for (const [id, load] of kept) {
		loadedPlugins.set(id, load);
	}
	return digest;
}
