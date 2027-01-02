import type { VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { StudentWatchHandlers } from "../../../../src/realtime/studentSocket";
import { heldLoads } from "../../../fakePlugins";
import {
	installedPlugin,
	loadEveryStylesheet,
	PLUGINS_LIST_URL,
	pluginsListResponse,
	refreshInstalledPlugins,
	servePlugin,
} from "../../../installedPlugins";
import { type MockedAxios, mountRoute, settle, stubVisualViewport } from "../../../questions";
import { httpError } from "../../../utils";

// F15, slice web (ADR-016): a joined student's page loads every question
// type's student components ahead of time, so nothing is fetched while a
// question opens. A type installed after the student joined is loaded the
// same way as soon as the page has it, and never its instructor's
// components. The student socket is a fake.

vi.mock("../../../../src/realtime/studentSocket", () => ({
	watchAsStudent: (_sessionId: string, _handlers: StudentWatchHandlers) => () => undefined,
}));

vi.mock("/plugins/org.example.joined-later/1.0.0/h1/web.mjs", async () => (await import("../../../installedPlugins")).servePluginModule("org.example.joined-later"));

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const mockedAxios = axios as unknown as MockedAxios;

const CODE = "K7PX3M";
const ME = "/api/participants/me";
const LATER = "org.example.joined-later";

const participant = {
	participant: { id: "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b", displayName: "Sam" },
	session: {
		sessionId: "5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35",
		status: "live",
		currentQuestionId: null,
		questionPhase: null,
		answerRevealed: false,
		resultsShown: false,
		updatedAt: "2026-12-27T10:00:00.000Z",
		qa: { open: false, slot: false, perMinute: 5 },
		joinCode: CODE,
		collectionTitle: "Week 3 quiz",
	},
};

/** What `GET /api/plugins` answers next. */
let listReply: () => Promise<unknown>;

let wrapper: VueWrapper | undefined;
let stopLoadingStylesheets: (() => void) | undefined;

beforeEach(() => {
	document.body.innerHTML = "";
	listReply = () => pluginsListResponse({ digest: "nothing", plugins: [] });
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === ME) {
			return { status: 200, data: participant };
		}
		if (url === PLUGINS_LIST_URL) {
			return listReply();
		}
		throw httpError(404, { error: "Not found." }, url);
	});
	stopLoadingStylesheets = loadEveryStylesheet();
});

afterEach(async () => {
	wrapper?.unmount();
	wrapper = undefined;
	listReply = () => pluginsListResponse({ digest: "nothing", plugins: [] });
	const refresh = (await import("../../../../src/question-types") as { refreshInstalledPlugins?: () => Promise<void> }).refreshInstalledPlugins;
	await refresh?.();
	stopLoadingStylesheets?.();
	stopLoadingStylesheets = undefined;
});

describe("a joined student's page, when a type is installed", () => {
	test("loads the new type's student components as soon as it has the type, and never its instructor's", async () => {
		wrapper = await mountRoute(`/join/${CODE}`);
		expect(document.querySelector("h1")?.textContent).toMatch(/You[’']re in as Sam/);

		const held = heldLoads();
		servePlugin(LATER, { label: "Joined later", loaders: held.loaders });
		listReply = () => pluginsListResponse({ digest: "with-later", plugins: [installedPlugin(LATER)] });
		await refreshInstalledPlugins();
		await settle();

		expect(held.student.calls(), "the new type's student components load ahead of its first question").toBe(1);
		expect(held.instructor.calls(), "a student's page never fetches the instructor's components").toBe(0);
	});
});
