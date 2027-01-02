import { type InstalledPlugin, type InstalledPluginsResponse, pluginFilePath } from "@engageed/shared";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { questionType, questionTypes } from "../../../src/question-types";
import { HOST_STYLESHEET } from "../../../src/question-types/hostStyles";
import {
	importedPlugins,
	installedPlugin,
	linkedStylesheets,
	loadEveryStylesheet,
	PLUGINS_LIST_URL,
	pluginsListResponse,
	refreshInstalledPlugins,
	servePlugin,
} from "../../installedPlugins";
import { type MockedAxios, settle } from "../../questions";
import { httpError, networkError } from "../../utils";

// F15, slice web (ADR-016): the web app's registry holds the installed
// plugins beside the bundled ones. `refreshInstalledPlugins` reads
// `GET /api/plugins`, and for each listed plugin it does not have yet it
// loads the host stylesheet, then the plugin's own `web.css` when it has
// one, then imports its web code from `pluginFilePath(plugin, "web.mjs")`
// and takes its default export, the plugin. The plugins go through
// `createWebRegistry`'s checks with the bundled ones and are offered after
// them, in the list's order. A plugin that fails to load, or that the checks
// refuse, is left out and logged by its id, and nothing else is affected
// (B4). With nothing installed, nothing under /plugin-host/ is fetched (B5).
//
// Each plugin's web code is served by `vi.mock` on its file's path.

vi.mock("/plugins/org.example.styled/1.0.0/h1/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("org.example.styled"));
vi.mock("/plugins/org.example.alpha/1.0.0/h1/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("org.example.alpha"));
vi.mock("/plugins/org.example.beta/2.1.0/h7/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("org.example.beta"));
vi.mock("/plugins/org.example.broken/1.0.0/h1/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("org.example.broken"));
vi.mock("/plugins/org.example.sound/1.0.0/h1/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("org.example.sound"));
vi.mock("/plugins/org.example.partless/1.0.0/h1/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("org.example.partless"));
vi.mock("/plugins/io.github.m-messer.engageed.mcq/1.0.0/h1/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("impostor"));
vi.mock("/plugins/org.example.upgraded/1.0.0/h1/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("upgraded-1"));
vi.mock("/plugins/org.example.upgraded/1.1.0/h2/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("upgraded-2"));
vi.mock("/plugins/org.example.kept/1.0.0/h1/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("org.example.kept"));

const mockedAxios = axios as unknown as MockedAxios;

/** The bundled types, in the order instructors are offered them. */
const BUNDLED = ["io.github.m-messer.engageed.mcq", "io.github.m-messer.engageed.maths-expression", "io.github.m-messer.engageed.stack", "io.github.m-messer.engageed.short-answer", "io.github.m-messer.engageed.qa"];

/** What `GET /api/plugins` answers next. */
let listReply: () => Promise<unknown>;

function listing(digest: string, plugins: InstalledPlugin[]): () => Promise<unknown> {
	const list: InstalledPluginsResponse = { digest, plugins };
	return () => pluginsListResponse(list);
}

let stopLoadingStylesheets: (() => void) | undefined;

beforeEach(() => {
	listReply = listing("nothing", []);
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === PLUGINS_LIST_URL) {
			return listReply();
		}
		throw httpError(404, { error: "Not found." }, url);
	});
	stopLoadingStylesheets = loadEveryStylesheet();
});

afterEach(async () => {
	// Back to nothing installed, so the next test starts from the bundled types alone.
	listReply = listing("nothing", []);
	const refresh = (await import("../../../src/question-types") as { refreshInstalledPlugins?: () => Promise<void> }).refreshInstalledPlugins;
	await refresh?.();
	stopLoadingStylesheets?.();
	stopLoadingStylesheets = undefined;
	vi.restoreAllMocks();
});

/** Every message the app wrote to the console as an error or a warning while `run` ran, as one text each. */
async function consoleMessagesDuring(run: () => Promise<void>): Promise<string[]> {
	const messages: string[] = [];
	const record = (...parts: unknown[]) => {
		messages.push(parts.map((part) => (part instanceof Error ? part.message : String(part))).join(" "));
	};
	vi.spyOn(console, "error").mockImplementation(record);
	vi.spyOn(console, "warn").mockImplementation(record);
	await run();
	return messages;
}

describe("installed plugins in the web registry", () => {
	// First in the file, while nothing has linked the host stylesheet.
	test("with nothing installed, imports nothing and links nothing from /plugin-host/ (B5)", async () => {
		const before = importedPlugins().length;
		listReply = listing("nothing-at-all", []);

		await refreshInstalledPlugins();

		expect(questionTypes().map((plugin) => plugin.type)).toEqual(BUNDLED);
		expect(importedPlugins()).toHaveLength(before);
		expect(linkedStylesheets().filter((href) => href.startsWith("/plugin-host/"))).toEqual([]);
		expect(mockedAxios.get.mock.calls.some(([url]) => url === PLUGINS_LIST_URL), "it read the list").toBe(true);
	});

	// Next, while the host stylesheet has still not been linked.
	test("loads the host stylesheet and the plugin's own web.css before it imports the plugin's code", async () => {
		stopLoadingStylesheets?.();
		const styled = installedPlugin("org.example.styled", { stylesheet: true });
		servePlugin("org.example.styled", { label: "Styled" });
		listReply = listing("styled", [styled]);
		const ownStylesheet = pluginFilePath(styled, "web.css");

		const refreshing = refreshInstalledPlugins();
		await settle();

		const pending = [HOST_STYLESHEET, ownStylesheet];
		while (pending.length > 0) {
			expect(importedPlugins(), `the plugin's code waits for ${pending.join(" and ")}`).not.toContain("org.example.styled");
			const linked = [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].find((link) => pending.includes(link.getAttribute("href") ?? ""));
			expect(linked, `one of ${pending.join(" and ")} is linked`).toBeDefined();
			if (!linked) {
				break;
			}
			pending.splice(pending.indexOf(linked.getAttribute("href") ?? ""), 1);
			linked.dispatchEvent(new Event("load"));
			await settle();
		}
		await refreshing;

		expect(importedPlugins()).toContain("org.example.styled");
		expect(questionType("org.example.styled")?.web.label).toBe("Styled");
	});

	test("loads each listed plugin's web part from its file, offered after the bundled types in the list's order", async () => {
		servePlugin("org.example.alpha", { label: "Alpha" });
		servePlugin("org.example.beta", { label: "Beta" });
		const alpha = installedPlugin("org.example.alpha");
		const beta = installedPlugin("org.example.beta", { version: "2.1.0", hash: "h7" });
		listReply = listing("alpha-beta", [alpha, beta]);

		await refreshInstalledPlugins();

		expect(questionTypes().map((plugin) => plugin.type)).toEqual([...BUNDLED, "org.example.alpha", "org.example.beta"]);
		expect(questionType("org.example.alpha")?.web.label).toBe("Alpha");
		expect(questionType("org.example.beta")?.web.label).toBe("Beta");
		expect(importedPlugins()).toEqual(expect.arrayContaining(["org.example.alpha", "org.example.beta"]));
		expect(linkedStylesheets(), "the host stylesheet goes ahead of the first installed plugin").toContain(HOST_STYLESHEET);
		expect(linkedStylesheets(), "neither plugin has a web.css").not.toContain(pluginFilePath(alpha, "web.css"));
		expect(linkedStylesheets()).not.toContain(pluginFilePath(beta, "web.css"));
	});

	test("leaves out a plugin whose web code fails to load, saying so by its id, and every other type still works (B4)", async () => {
		servePlugin("org.example.broken", { fails: true });
		servePlugin("org.example.sound", { label: "Sound" });
		listReply = listing("broken-sound", [installedPlugin("org.example.broken"), installedPlugin("org.example.sound")]);

		const messages = await consoleMessagesDuring(() => refreshInstalledPlugins());

		expect(questionType("org.example.broken")).toBeUndefined();
		expect(questionType("org.example.sound")?.web.label).toBe("Sound");
		expect(questionTypes().map((plugin) => plugin.type)).toEqual([...BUNDLED, "org.example.sound"]);
		expect(messages.some((message) => message.includes("org.example.broken")), `a message names the plugin: ${JSON.stringify(messages)}`).toBe(true);
	});

	test("leaves out a plugin the registry's checks refuse, with no web part or with a bundled type's id, and keeps the rest", async () => {
		servePlugin("org.example.partless", { label: "Partless", shape: (plugin) => ({ ...plugin, web: undefined }) });
		servePlugin("impostor", { type: "io.github.m-messer.engageed.mcq", label: "Impostor" });
		servePlugin("org.example.sound", { label: "Sound" });
		const mcq = questionType("io.github.m-messer.engageed.mcq");
		listReply = listing("refused", [
			installedPlugin("org.example.partless"),
			installedPlugin("io.github.m-messer.engageed.mcq"),
			installedPlugin("org.example.sound"),
		]);

		const messages = await consoleMessagesDuring(() => refreshInstalledPlugins());

		expect(questionType("org.example.partless")).toBeUndefined();
		expect(questionType("io.github.m-messer.engageed.mcq"), "the bundled type stays as it was").toBe(mcq);
		expect(questionType("io.github.m-messer.engageed.mcq")?.web.label).toBe("Multiple choice");
		expect(questionTypes().map((plugin) => plugin.type)).toEqual([...BUNDLED, "org.example.sound"]);
		expect(messages.some((message) => message.includes("org.example.partless")), `a message names the plugin: ${JSON.stringify(messages)}`).toBe(true);
	});

	test("takes an upgraded plugin's new version in place of the old, and drops a plugin no longer listed", async () => {
		servePlugin("upgraded-1", { type: "org.example.upgraded", label: "Version one" });
		servePlugin("upgraded-2", { type: "org.example.upgraded", label: "Version two" });
		listReply = listing("upgraded-1", [installedPlugin("org.example.upgraded")]);
		await refreshInstalledPlugins();
		expect(questionType("org.example.upgraded")?.web.label).toBe("Version one");

		listReply = listing("upgraded-2", [installedPlugin("org.example.upgraded", { version: "1.1.0", hash: "h2" })]);
		await refreshInstalledPlugins();
		expect(questionType("org.example.upgraded")?.web.label).toBe("Version two");
		expect(questionTypes().filter((plugin) => plugin.type === "org.example.upgraded")).toHaveLength(1);

		listReply = listing("none-again", []);
		await refreshInstalledPlugins();
		expect(questionType("org.example.upgraded")).toBeUndefined();
		expect(questionTypes().map((plugin) => plugin.type)).toEqual(BUNDLED);
	});

	test("keeps the types it has when the list cannot be read, and never rejects", async () => {
		servePlugin("org.example.kept", { label: "Kept" });
		listReply = listing("kept", [installedPlugin("org.example.kept")]);
		await refreshInstalledPlugins();

		listReply = async () => {
			throw networkError(PLUGINS_LIST_URL);
		};
		await expect(refreshInstalledPlugins()).resolves.toBeUndefined();
		listReply = async () => ({ status: 200, data: "<!doctype html>", headers: {} });
		await expect(refreshInstalledPlugins()).resolves.toBeUndefined();

		expect(questionType("org.example.kept")?.web.label).toBe("Kept");
	});
});
