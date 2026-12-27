import type { InstalledPlugin } from "@engageed/shared";
import { mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createApp, defineComponent, h, type PropType } from "vue";
import StudentQuestion from "../../../src/components/StudentQuestion.vue";
import { registerPlugins } from "../../../src/plugins";
import { studentComponents } from "../../fakePlugins";
import {
	installedPlugin,
	loadEveryStylesheet,
	PLUGINS_LIST_URL,
	pluginsListResponse,
	refreshInstalledPlugins,
	responseOf,
	servePlugin,
} from "../../installedPlugins";
import { settle, stubVisualViewport, uuid, vuetify } from "../../questions";
import { httpError } from "../../utils";

// F15, slice web, B2 (ADR-016): a student who joined before a plugin was
// installed sees a question of its type, and answers it, with no reload.
// The question reaches their page in the answer to
// `GET /api/participants/me/question`, which carries the new digest of the
// installed plugins; the app's response interceptor reads the list and loads
// the type before it hands that answer on, so the page never says the
// question can't be shown. axios is mocked, so the spec puts the
// interceptor that registering the app's plugins installs in front of every
// response, as axios does. The router and Vuetify plugins do nothing here.

vi.mock("../../../src/router", () => ({ default: { install: () => undefined } }));
vi.mock("../../../src/plugins/vuetify", () => ({ default: { install: () => undefined } }));

vi.mock("/plugins/org.example.dial/1.0.0/h1/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("org.example.dial"));

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const mockedAxios = vi.mocked(axios, true);

const DIAL = "org.example.dial";
const QUESTION_URL = "/api/participants/me/question";
const RESPONSE_URL = "/api/participants/me/response";
const CANNOT_SHOW = "This question can’t be shown here.";

interface DialAnswer { type: string, text: string }

const DialAnswerComponent = defineComponent({
	props: {
		question: { type: Object, required: true },
		modelValue: { type: Object as PropType<DialAnswer | null>, default: null },
		idPrefix: { type: String, required: true },
		disabled: Boolean,
	},
	emits: ["update:modelValue"],
	setup: (props, { emit }) => () => h("input", {
		"aria-label": "Your dial answer",
		"value": props.modelValue?.text ?? "",
		"disabled": props.disabled,
		"onInput": (event: Event) => emit("update:modelValue", { type: DIAL, text: (event.target as HTMLInputElement).value }),
	}),
});

const question = { id: uuid(7701), type: DIAL, prompt: "Turn the dial.", content: {} };

/** The installed list the server holds, and its digest, which every response carries. */
let installed: { digest: string, plugins: InstalledPlugin[] } = { digest: "before", plugins: [] };

let wrapper: VueWrapper | undefined;
let stopLoadingStylesheets: (() => void) | undefined;

/** The response interceptor that registering the app's plugins installs. */
function installedInterceptor(): (response: unknown) => unknown {
	registerPlugins(createApp({ render: () => null }));
	const installedHandlers = mockedAxios.interceptors.response.use.mock.calls.filter(([fulfilled]) => typeof fulfilled === "function");
	expect(installedHandlers, "registerPlugins installs a response interceptor").toHaveLength(1);
	return (installedHandlers[0]?.[0] ?? ((response: unknown) => response)) as (response: unknown) => unknown;
}

/** What the server answers each call with, with the installed plugins' digest. */
async function serve(url: string, body?: unknown) {
	if (url === PLUGINS_LIST_URL) {
		return pluginsListResponse(installed);
	}
	if (url === QUESTION_URL) {
		return responseOf(url, { question, phase: "open", answer: null, feedback: null }, installed.digest);
	}
	if (url === RESPONSE_URL) {
		return responseOf(url, { answer: (body as { answer: unknown }).answer, updatedAt: "2026-12-27T10:00:00.000Z" }, installed.digest);
	}
	throw httpError(404, { error: "Not found." }, url);
}

const studentStatus = () => document.getElementById("student-question-status")?.textContent?.trim() ?? "";
const dialInput = () => [...document.querySelectorAll<HTMLInputElement>("input")].find((input) => input.getAttribute("aria-label") === "Your dial answer");
const sendButton = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Send answer");

beforeEach(async () => {
	document.body.innerHTML = "";
	stopLoadingStylesheets = loadEveryStylesheet();
	servePlugin(DIAL, { label: "Dial", loaders: { loadStudentComponents: async () => studentComponents({ answer: DialAnswerComponent }) } });
	// The student's page has read the list once, before the install: nothing is installed.
	installed = { digest: "before", plugins: [] };
	mockedAxios.get.mockImplementation(async (url: string) => serve(url));
	await refreshInstalledPlugins();
});

afterEach(async () => {
	wrapper?.unmount();
	wrapper = undefined;
	installed = { digest: "after-test", plugins: [] };
	mockedAxios.get.mockImplementation(async (url: string) => serve(url));
	await refreshInstalledPlugins();
	stopLoadingStylesheets?.();
	stopLoadingStylesheets = undefined;
});

describe("a student who joined before a plugin was installed (B2)", () => {
	test("sees the new type's question without being told it can't be shown, and answers it, with no reload", async () => {
		const interceptor = installedInterceptor();
		mockedAxios.get.mockImplementation(async (url: string) => interceptor(await serve(url)) as never);
		mockedAxios.put.mockImplementation(async (url: string, body: unknown) => interceptor(await serve(url, body)) as never);

		// The plugin is installed, and the instructor opens a question of its type.
		installed = { digest: "after", plugins: [installedPlugin(DIAL)] };
		const statuses: string[] = [];
		wrapper = mount(StudentQuestion, {
			props: { openQuestionId: question.id, phase: "open", answerRevealed: false, title: "Week 3 quiz", name: "Sam" },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
		const status = document.getElementById("student-question-status");
		expect(status, "the polite status region").not.toBeNull();
		const observer = new MutationObserver(() => statuses.push(studentStatus()));
		observer.observe(status!, { childList: true, characterData: true, subtree: true });
		await settle();
		observer.disconnect();

		expect(dialInput(), "the type's answer component").toBeDefined();
		expect(statuses, "what the status region said along the way").not.toContain(CANNOT_SHOW);
		expect(studentStatus()).toBe("A new question is open.");

		dialInput()!.value = "7";
		dialInput()!.dispatchEvent(new Event("input", { bubbles: true }));
		await settle();
		sendButton()?.click();
		await settle();

		expect(mockedAxios.put).toHaveBeenCalledWith(RESPONSE_URL, { questionId: question.id, answer: { type: DIAL, text: "7" } }, expect.anything());
		expect(studentStatus()).toBe("Answer sent. You can change it until the question closes.");
	});
});
