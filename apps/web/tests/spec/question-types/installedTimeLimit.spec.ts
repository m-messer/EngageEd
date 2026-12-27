import { type InstalledPlugin, pluginFilePath } from "@engageed/shared";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { followInstalledPlugins } from "../../../src/plugins/installedPlugins";
import { installedPluginFailed, questionType, readingInstalledPlugins } from "../../../src/question-types";
import { installedPlugin, linkedStylesheets, PLUGINS_LIST_URL, pluginsListResponse, refreshInstalledPlugins, responseOf } from "../../installedPlugins";
import type { MockedAxios } from "../../questions";
import { httpError } from "../../utils";

// F15 review finding: every API response waits for a read of the installed
// list that its digest starts, and that read waits for each listed plugin's
// stylesheets and web code. One plugin that never finishes loading, or a
// list that never answers, must not hold every response on the page: each
// plugin's load, and the list's request, is given the server's time limit
// for loading a plugin, and a plugin that runs past it counts as failed to
// load, logged by its id.

/** Web code whose evaluation never finishes, as a module with a top-level await that never settles does. */
vi.mock("/plugins/org.example.stalled/1.0.0/h1/web.mjs", () => new Promise(() => undefined));

/** The server's `PLUGIN_LOAD_TIMEOUT_MS`. */
const TIME_LIMIT_MS = 10_000;

const STALLED = "org.example.stalled";
const UNSTYLED = "org.example.unstyled";

vi.mock("/plugins/org.example.unstyled/1.0.0/h1/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("org.example.unstyled"));

const mockedAxios = axios as unknown as MockedAxios;

/** What `GET /api/plugins` answers next. */
let listReply: () => Promise<unknown>;

function listing(digest: string, plugins: InstalledPlugin[]): () => Promise<unknown> {
	return () => pluginsListResponse({ digest, plugins });
}

/** Stylesheets whose `load` never fires, by href; every other one loads, as a browser does once it has fetched it. */
const stalledStylesheets = new Set<string>();

function loadStylesheetsButStalled(): () => void {
	const observer = new MutationObserver((changes) => {
		for (const change of changes) {
			for (const node of change.addedNodes) {
				if (node instanceof HTMLLinkElement && node.rel === "stylesheet" && !stalledStylesheets.has(node.getAttribute("href") ?? "")) {
					queueMicrotask(() => node.dispatchEvent(new Event("load")));
				}
			}
		}
	});
	observer.observe(document.head, { childList: true });
	return () => observer.disconnect();
}

/** The response interceptor `followInstalledPlugins` installs on the shared axios instance. */
function installedInterceptor(): (response: unknown) => Promise<unknown> {
	vi.mocked(axios.interceptors.response.use).mockClear();
	followInstalledPlugins();
	const [fulfilled] = vi.mocked(axios.interceptors.response.use).mock.calls[0] ?? [];
	return async (response) => (fulfilled as (response: unknown) => unknown)(response);
}

/** Whether `promise` has settled by now. */
function tracked(promise: Promise<unknown>): () => boolean {
	let settled = false;
	promise.then(
		() => (settled = true),
		() => (settled = true),
	);
	return () => settled;
}

/** A response to one of the instructor's calls, carrying `digest`. */
const collectionsResponse = (digest: string) => responseOf("/api/collections", { collections: [] }, digest);

let stopLoadingStylesheets: (() => void) | undefined;
let errors: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
	stopLoadingStylesheets = loadStylesheetsButStalled();
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === PLUGINS_LIST_URL) {
			return listReply();
		}
		throw httpError(404, { error: "Not found." }, url);
	});
	listReply = listing("base", []);
	await refreshInstalledPlugins();
	mockedAxios.get.mockClear();
	errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
	vi.useRealTimers();
	errors.mockRestore();
	stopLoadingStylesheets?.();
	stopLoadingStylesheets = undefined;
	stalledStylesheets.clear();
});

describe("loading installed plugins within a time limit", () => {
	test("a plugin whose web code never finishes loading holds another call's response no longer than the limit, and counts as failed", async () => {
		const fulfilled = installedInterceptor();
		listReply = listing("with-stalled", [installedPlugin(STALLED)]);
		const response = await collectionsResponse("with-stalled");

		const handed = tracked(fulfilled(response));
		await vi.advanceTimersByTimeAsync(TIME_LIMIT_MS);

		expect(handed(), "the response is handed on once the limit has passed").toBe(true);
		expect(questionType(STALLED)).toBeUndefined();
		expect(installedPluginFailed(STALLED)).toBe(true);
		expect(errors.mock.calls.some(([message]: unknown[]) => String(message).includes(STALLED)), "the stalled plugin is logged by its id").toBe(true);
	});

	test("a plugin whose stylesheet never loads holds another call's response no longer than the limit, counts as failed, and its stylesheet is unlinked", async () => {
		const fulfilled = installedInterceptor();
		const plugin = installedPlugin(UNSTYLED, { stylesheet: true });
		stalledStylesheets.add(pluginFilePath(plugin, "web.css"));
		listReply = listing("with-unstyled", [plugin]);
		const response = await collectionsResponse("with-unstyled");

		const handed = tracked(fulfilled(response));
		await vi.advanceTimersByTimeAsync(TIME_LIMIT_MS);

		expect(handed(), "the response is handed on once the limit has passed").toBe(true);
		expect(questionType(UNSTYLED)).toBeUndefined();
		expect(installedPluginFailed(UNSTYLED)).toBe(true);
		expect(errors.mock.calls.some(([message]: unknown[]) => String(message).includes(UNSTYLED)), "the plugin is logged by its id").toBe(true);
		expect(linkedStylesheets()).not.toContain(pluginFilePath(plugin, "web.css"));
	});

	test("a list that never answers holds another call's response no longer than the limit, and the request itself has a timeout", async () => {
		const fulfilled = installedInterceptor();
		listReply = () => new Promise(() => undefined);
		const response = await collectionsResponse("with-silence");

		const handed = tracked(fulfilled(response));
		await vi.advanceTimersByTimeAsync(TIME_LIMIT_MS);

		expect(handed(), "the response is handed on once the limit has passed").toBe(true);
		expect(readingInstalledPlugins()).toBe(false);
		expect(mockedAxios.get).toHaveBeenCalledWith(PLUGINS_LIST_URL, expect.objectContaining({ timeout: TIME_LIMIT_MS }));
	});
});
