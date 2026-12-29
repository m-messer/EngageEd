import type { InstalledPlugin } from "@engageed/shared";
import { mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import AddQuestionButton from "../../../../src/components/questions/AddQuestionButton.vue";
import { questionTypes } from "../../../../src/question-types";
import {
	installedPlugin,
	loadEveryStylesheet,
	PLUGINS_LIST_URL,
	pluginsListResponse,
	servePlugin,
} from "../../../installedPlugins";
import { type MockedAxios, router, settle, stubVisualViewport, vuetify, week3 } from "../../../questions";
import { httpError } from "../../../utils";

// F15, slice web, B1 (ADR-016): the "Add a question" menu reads the
// installed list again each time it is opened, so a type installed while
// the collection page is open is offered at the menu's next opening, with no
// reload. The collection page has no socket to hear of an install, and an
// instructor may make no other call between opening the page and the menu.

vi.mock("/plugins/org.example.rating/1.0.0/h1/web.mjs", async () => (await import("../../../installedPlugins")).servePluginModule("org.example.rating"));

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const mockedAxios = axios as unknown as MockedAxios;

/** What `GET /api/plugins` answers next. */
let listReply: () => Promise<unknown>;

function listing(digest: string, plugins: InstalledPlugin[]): () => Promise<unknown> {
	return () => pluginsListResponse({ digest, plugins });
}

const listReads = () => mockedAxios.get.mock.calls.filter(([url]) => url === PLUGINS_LIST_URL).length;

/** The "Add a question" button, by its role and name. */
function addButton(): HTMLButtonElement {
	const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent?.trim() === "Add a question");
	expect(button, "a button named Add a question").toBeDefined();
	return button!;
}

/** The menu's choices, each as its name and where it leads. */
function offered(): [string, string | null][] {
	return [...document.querySelectorAll<HTMLAnchorElement>('[aria-label="Question types"] a')].map((link) => [link.textContent?.trim() ?? "", link.getAttribute("href")]);
}

let wrapper: VueWrapper | undefined;
let stopLoadingStylesheets: (() => void) | undefined;

beforeEach(() => {
	document.body.innerHTML = "";
	listReply = listing("nothing", []);
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === PLUGINS_LIST_URL) {
			return listReply();
		}
		throw httpError(404, { error: "Not found." }, url);
	});
	servePlugin("org.example.rating", { label: "Rating" });
	stopLoadingStylesheets = loadEveryStylesheet();
});

afterEach(async () => {
	wrapper?.unmount();
	wrapper = undefined;
	listReply = listing("nothing", []);
	const refresh = (await import("../../../../src/question-types") as { refreshInstalledPlugins?: () => Promise<void> }).refreshInstalledPlugins;
	await refresh?.();
	stopLoadingStylesheets?.();
	stopLoadingStylesheets = undefined;
});

describe("Add a question, with plugins installed while the page is open (B1)", () => {
	test("reads the installed list each time it opens, and offers a type installed since at its next opening", async () => {
		const bundled = questionTypes().map((plugin) => plugin.web.label);
		wrapper = mount(AddQuestionButton, {
			props: { collectionId: week3.id },
			global: { plugins: [vuetify, router] },
			attachTo: document.body,
		});
		await settle();

		addButton().click();
		await settle();
		expect(listReads(), "opening the menu reads the installed list").toBe(1);
		expect(offered().map(([label]) => label)).toEqual(bundled);

		// Closed again, then the plugin is installed on the server.
		addButton().click();
		await settle();
		listReply = listing("with-rating", [installedPlugin("org.example.rating")]);

		addButton().click();
		await settle();

		expect(listReads(), "the next opening reads it again").toBeGreaterThanOrEqual(2);
		expect(offered()).toEqual([
			...questionTypes().filter((plugin) => plugin.type !== "org.example.rating").map((plugin): [string, string] => [plugin.web.label, `/collections/${week3.id}/questions/new?type=${plugin.type}`]),
			["Rating", `/collections/${week3.id}/questions/new?type=org.example.rating`],
		]);
	});
});
