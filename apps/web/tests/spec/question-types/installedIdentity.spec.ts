import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { installedPluginFailed, questionType } from "../../../src/question-types";
import {
	installedPlugin,
	loadEveryStylesheet,
	linkedStylesheets,
	PLUGINS_LIST_URL,
	pluginsListResponse,
	refreshInstalledPlugins,
	servePlugin,
} from "../../installedPlugins";
import type { MockedAxios } from "../../questions";
import { httpError } from "../../utils";

// ADR-016: an installed plugin's web code is taken only as the plugin it was
// listed as. Web code that gives another type is left out, and its own
// stylesheet goes with it. A plugin left out, by that or by the registry's
// checks, counts as one that could not be loaded, so its questions say so.

vi.mock("/plugins/org.example.refused/1.0.0/h1/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("org.example.refused"));
vi.mock("/plugins/org.example.listed/1.0.0/h1/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("org.example.listed"));

const mockedAxios = axios as unknown as MockedAxios;
let listReply: () => Promise<unknown>;
let stopLoadingStylesheets: (() => void) | undefined;

beforeEach(() => {
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === PLUGINS_LIST_URL) {
			return listReply();
		}
		throw httpError(404, { error: "Not found." }, url);
	});
	stopLoadingStylesheets = loadEveryStylesheet();
	vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
	listReply = () => pluginsListResponse({ digest: "nothing", plugins: [] });
	await refreshInstalledPlugins();
	stopLoadingStylesheets?.();
	vi.restoreAllMocks();
});

describe("an installed plugin's identity", () => {
	test("leaves out web code that gives a type other than the plugin listed, and unlinks its stylesheet", async () => {
		servePlugin("org.example.listed", { type: "org.example.other", label: "Other" });
		listReply = () => pluginsListResponse({ digest: "listed", plugins: [installedPlugin("org.example.listed", { stylesheet: true })] });

		await refreshInstalledPlugins();

		expect(questionType("org.example.other")).toBeUndefined();
		expect(questionType("org.example.listed")).toBeUndefined();
		expect(linkedStylesheets()).not.toContain("/plugins/org.example.listed/1.0.0/h1/web.css");
		expect(installedPluginFailed("org.example.listed")).toBe(true);
	});

	test("counts a plugin the registry's checks refuse as one that could not be loaded", async () => {
		servePlugin("org.example.refused", { shape: (plugin) => ({ ...plugin, web: undefined }) });
		listReply = () => pluginsListResponse({ digest: "refused", plugins: [installedPlugin("org.example.refused")] });

		await refreshInstalledPlugins();

		expect(questionType("org.example.refused")).toBeUndefined();
		expect(installedPluginFailed("org.example.refused")).toBe(true);
	});
});
