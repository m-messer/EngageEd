import { mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defineComponent, h } from "vue";
import * as participantsApi from "../../../src/api/participants";
import StudentQuestion from "../../../src/components/StudentQuestion.vue";
import { studentComponents } from "../../fakePlugins";
import {
	heldReply,
	installedPlugin,
	loadEveryStylesheet,
	PLUGINS_LIST_URL,
	pluginsListResponse,
	refreshInstalledPlugins,
	servePlugin,
} from "../../installedPlugins";
import { type MockedAxios, settle, stubVisualViewport, uuid, vuetify } from "../../questions";
import { httpError } from "../../utils";

// ADR-016: a student's question can arrive before its installed type does.
// Once the type arrives, the answer starts from the type's empty answer, as
// it does for a type the page already had.

vi.mock("../../../src/api/participants", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../src/api/participants")>();
	return { ...actual, currentQuestion: vi.fn() };
});

vi.mock("/plugins/org.example.arriving/1.0.0/h1/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("org.example.arriving"));

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const mockedAxios = axios as unknown as MockedAxios;
const participants = vi.mocked(participantsApi);
const ARRIVING = "org.example.arriving";

/** The answer the type's component was last given. */
let given: unknown = "never rendered";

const ArrivingAnswer = defineComponent({
	props: { question: { type: Object, required: true }, modelValue: { type: Object, default: null }, idPrefix: { type: String, required: true }, disabled: Boolean },
	setup: (props) => () => {
		given = props.modelValue;
		return h("p", "Arriving answer");
	},
});

let listReply: () => Promise<unknown>;
let wrapper: VueWrapper | undefined;
let stopLoadingStylesheets: (() => void) | undefined;

beforeEach(() => {
	document.body.innerHTML = "";
	given = "never rendered";
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === PLUGINS_LIST_URL) {
			return listReply();
		}
		throw httpError(404, { error: "Not found." }, url);
	});
	servePlugin(ARRIVING, { label: "Arriving", loaders: { loadStudentComponents: async () => studentComponents({ answer: ArrivingAnswer }) } });
	stopLoadingStylesheets = loadEveryStylesheet();
});

afterEach(async () => {
	wrapper?.unmount();
	wrapper = undefined;
	listReply = () => pluginsListResponse({ digest: "nothing", plugins: [] });
	await refreshInstalledPlugins();
	stopLoadingStylesheets?.();
});

describe("a student's question whose type arrives after it", () => {
	test("starts the answer from the type's empty answer once the type arrives", async () => {
		const list = heldReply<unknown>();
		listReply = () => list.promise;
		const reading = refreshInstalledPlugins();
		const question = { id: uuid(7201), type: ARRIVING, prompt: "Arriving prompt", content: {} };
		participants.currentQuestion.mockResolvedValue({ question, phase: "open", answer: null, feedback: null } as never);

		wrapper = mount(StudentQuestion, {
			props: { openQuestionId: question.id, phase: "open", answerRevealed: false, title: "Week 3 quiz", name: "Sam" },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
		await settle();
		list.resolve(await pluginsListResponse({ digest: "with-arriving", plugins: [installedPlugin(ARRIVING)] }));
		await reading;
		await settle();

		expect(given).toEqual({ text: "", type: ARRIVING });
	});
});
